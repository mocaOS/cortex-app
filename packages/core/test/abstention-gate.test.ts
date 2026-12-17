/**
 * Wave 42 A2 — red-proof tests for the evidence-sufficiency & abstention gate.
 *
 * Each refusal rule is paired with positive controls that must NOT abstain:
 * strong paraphrases, crisp reranker wins, exact entity matches, plain-year
 * mentions and cross-lingual EN/DE queries.
 */

import { describe, expect, test } from "bun:test";

import {
  evaluateAbstentionGate,
  isMultiHopOrClauseQuery,
  type AbstentionCandidate,
  type AbstentionGateInput,
} from "../src/abstention-gate.ts";

function candidate(
  id: string,
  content: string,
  score: number,
  extras: Partial<AbstentionCandidate> = {},
): AbstentionCandidate {
  return {
    id,
    content,
    score,
    denseScore: score,
    ftsHit: false,
    ...extras,
  };
}

function baseInput(overrides: Partial<AbstentionGateInput> = {}): AbstentionGateInput {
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

describe("Rule 1 — calibrated dense-only OOD floor", () => {
  for (const [label, dense] of [
    ["q56-shaped", 0.438],
    ["q59-shaped", 0.484],
    ["q60-shaped", 0.504],
  ] as const) {
    test(`${label} OOD query abstains as ungrounded_dense_ood`, () => {
      const verdict = evaluateAbstentionGate(
        baseInput({
          query: label === "q60-shaped" ? "Neptune kombucha brewery?" : "Quokka sourdough hydration?",
          candidates: [
            candidate("c1", "The Harborlight Bridge inspection is scheduled every 60 days.", dense, {
              rerankScore: 0.11,
            }),
            candidate("c2", "The Tangerine queue belongs to the ledger team.", dense - 0.03, {
              rerankScore: 0.09,
            }),
            candidate("c3", "Windrose Observatory logs are retained for 270 days.", dense - 0.06, {
              rerankScore: 0.07,
            }),
          ],
          ftsTotalCandidates: 0,
        }),
      );
      expect(verdict.abstain).toBe(true);
      expect(verdict.reason).toBe("ungrounded_dense_ood");
      expect(verdict.diagnostics.topDense).toBe(dense);
    });
  }

  test("positive control: real cross-lingual EN/DE match passes", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Wie oft wird die Prüfung durchgeführt?",
        candidates: [
          candidate("c1", "The inspection is performed every 60 days.", 0.71, {
            denseScore: 0.71,
            rerankScore: 0.25,
          }),
        ],
        ftsTotalCandidates: 0,
      }),
    );
    expect(verdict.diagnostics.crossLingualDetected).toBe(true);
    expect(verdict.abstain).toBe(false);
  });

  test("positive control: crisp reranker win passes despite low dense score", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "How is the inspection scheduled?",
        candidates: [
          candidate("c1", "The inspection is scheduled every 60 days.", 0.52, {
            denseScore: 0.52,
            rerankScore: 0.86,
          }),
          candidate("c2", "Unrelated depot maintenance notes.", 0.5, {
            denseScore: 0.5,
            rerankScore: 0.08,
          }),
          candidate("c3", "Other regional freight notes.", 0.49, {
            denseScore: 0.49,
            rerankScore: 0.05,
          }),
        ],
        ftsTotalCandidates: 0,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("positive control: dense score >= 0.62 passes even with zero lexical hits", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "How frequently is the bridge checked?",
        candidates: [
          candidate("c1", "The Harborlight Bridge inspection is scheduled every 60 days.", 0.65, {
            denseScore: 0.65,
            rerankScore: 0.22,
          }),
        ],
        ftsTotalCandidates: 0,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });
});

describe("Rule 2a — versioned/code identifier homonyms", () => {
  test("query naming Orion-9 against an Orion-7 document abstains", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What is the SLA for Orion-9?",
        candidates: [
          candidate("c1", "Orion-7 has 99.9% SLA.", 0.6, {
            denseScore: 0.6,
            rerankScore: 0.45,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("near_homonym_mismatch");
    expect(verdict.diagnostics.codeTokensMissing).toContain("orion-9");
  });

  test("positive control: query naming Orion-7 against Orion-7 passes", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What is the SLA for Orion-7?",
        candidates: [
          candidate("c1", "Orion-7 has 99.9% SLA.", 0.6, {
            denseScore: 0.6,
            rerankScore: 0.45,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.anchorsMatched).toContain("orion-7");
  });

  test("plain four-digit years are not treated as code anchors", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What is the 2025 SLA for Orion-7?",
        candidates: [
          candidate("c1", "Orion-7 has 99.9% SLA.", 0.6, {
            denseScore: 0.6,
            rerankScore: 0.45,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.anchorsFound).not.toContain("2025");
    expect(verdict.diagnostics.codeTokensMissing).not.toContain("2025");
  });
});

describe("Rule 2b — multi-word proper-noun homonyms", () => {
  test("query naming Aurora Payroll against Aurora Payments abstains", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Who owns Aurora Payroll?",
        candidates: [
          candidate("c1", "Aurora Payments is owned by team-core.", 0.62, {
            denseScore: 0.62,
            rerankScore: 0.3,
            ftsHit: true,
          }),
          candidate("c2", "Team-core owns the billing ledger.", 0.4, {
            denseScore: 0.4,
            rerankScore: 0.1,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 2,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("near_homonym_mismatch");
  });

  test("positive control: query naming Aurora Payments passes", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Who owns Aurora Payments?",
        candidates: [
          candidate("c1", "Aurora Payments is owned by team-core.", 0.62, {
            denseScore: 0.62,
            rerankScore: 0.4,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.anchorsMatched).toContain("aurora payments");
  });

  test("positive control: very confident neural rerank overrides homonym doubt", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Who owns Aurora Payroll?",
        candidates: [
          candidate("c1", "Aurora Payments is owned by team-core.", 0.62, {
            denseScore: 0.62,
            rerankScore: 0.9,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });
});

describe("Rule 3 — plausible unsupported premise guard", () => {
  test("entity present but predicate unsupported abstains", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What is the drone delivery budget for Atlas Corp?",
        candidates: [
          candidate("c1", "Atlas Corp operates regional freight depots in Munich.", 0.52, {
            denseScore: 0.52,
            rerankScore: 0.15,
            ftsHit: true,
          }),
          candidate("c2", "Regional depots report to the freight division.", 0.44, {
            denseScore: 0.44,
            rerankScore: 0.1,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 2,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("insufficient_premise_support");
  });

  test("positive control: high dense cosine paraphrase passes", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What is the drone delivery budget for Atlas Corp?",
        candidates: [
          candidate("c1", "Atlas Corp operates regional freight depots in Munich.", 0.74, {
            denseScore: 0.74,
            rerankScore: 0.4,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("positive control: high reranker score paraphrase passes", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What is the drone delivery budget for Atlas Corp?",
        candidates: [
          candidate("c1", "Atlas Corp operates regional freight depots in Munich.", 0.52, {
            denseScore: 0.52,
            rerankScore: 0.78,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("positive control: EN/DE cross-lingual pair with zero lexical overlap passes", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Wie hoch ist das Budget für die Drohnenlieferung?",
        candidates: [
          candidate("c1", "The Atlas Corp operates regional freight depots in Munich.", 0.52, {
            denseScore: 0.52,
            rerankScore: 0.15,
            ftsHit: false,
          }),
        ],
        ftsTotalCandidates: 0,
      }),
    );
    expect(verdict.diagnostics.crossLingualDetected).toBe(true);
    expect(verdict.abstain).toBe(false);
  });

  test("positive control: direct factual lookup passes", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "How often is the Harborlight Bridge inspection scheduled?",
        candidates: [
          candidate("c1", "The Harborlight Bridge inspection is scheduled every 60 days.", 0.66, {
            denseScore: 0.66,
            rerankScore: 0.8,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("positive control: short broad query never triggers the premise guard", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Atlas Corp?",
        candidates: [
          candidate("c1", "Atlas Corp operates regional freight depots in Munich.", 0.61, {
            denseScore: 0.61,
            rerankScore: 0.3,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });
});

describe("Rule 2c — same-language missing entity anchor", () => {
  test("query naming an absent proper entity abstains in the dense-only band", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Which strongbox contains the Caldera Annex dossier?",
        candidates: [
          candidate("c1", "A regional freight depot operates in Munich.", 0.6, {
            denseScore: 0.6,
            rerankScore: 0.2,
            ftsHit: false,
          }),
        ],
        ftsTotalCandidates: 0,
        neuralReranked: false,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("missing_entity_anchor");
  });

  test("positive control: present entity anchor passes", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Which strongbox contains the Caldera Annex dossier?",
        candidates: [
          candidate("c1", "The Caldera Annex dossier is filed in Strongbox-Ash.", 0.6, {
            denseScore: 0.6,
            rerankScore: 0.5,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });
});

describe("reviewer regressions — zero false abstentions", () => {
  test("DSGVO-17 query does not treat 'DSGVO-17 require' as a proper phrase", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What does compliance rule DSGVO-17 require for EU tenant data?",
        candidates: [
          candidate(
            "c1",
            "Compliance rule DSGVO-17: EU tenant data must remain in the Frankfurt region and be erased within 30 days of a verified deletion request.",
            0.52,
            { denseScore: 0.52, rerankScore: 0.15, ftsHit: true },
          ),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.anchorsFound).toContain("dsgvo-17");
    expect(verdict.diagnostics.anchorsFound).not.toContain("dsgvo-17 require");
  });

  test("'Meridian database' is not merged into a proper phrase against 'Meridian outages'", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Who owns the Meridian database?",
        candidates: [
          candidate("c1", "Meridian outages are tracked weekly.", 0.64, {
            denseScore: 0.64,
            rerankScore: 0.2,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.anchorsFound).toContain("meridian");
    expect(verdict.diagnostics.anchorsFound).not.toContain("meridian database");
  });

  test("plural/singular phrase tokens match cleanly ('Meridian incidents' vs 'Meridian incident')", () => {
    for (const query of [
      "Which runbook is mandated for Meridian incidents and who mandates it?",
      "Which runbook applies to Meridian Incidents?",
    ]) {
      const verdict = evaluateAbstentionGate(
        baseInput({
          query,
          candidates: [
            candidate(
              "c1",
              "The Sable runbook is mandated by the payments team for Meridian incident.",
              0.58,
              { denseScore: 0.58, rerankScore: 0.3, ftsHit: true },
            ),
          ],
          ftsTotalCandidates: 1,
        }),
      );
      expect(verdict.abstain).toBe(false);
    }
  });

  test("German p95-Latenz query against English p95 latency gold doc abstains false", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Welche p95-Latenz und monatliche Verfügbarkeit garantiert der öffentliche Recall-Endpunkt?",
        candidates: [
          candidate(
            "c1",
            "The public Recall endpoint guarantees a p95 latency of 180 ms and 99.95% monthly availability.",
            0.6,
            { denseScore: 0.6, rerankScore: 0.2, ftsHit: false },
          ),
        ],
        ftsTotalCandidates: 0,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.crossLingualDetected).toBe(true);
    expect(verdict.diagnostics.anchorsFound).toContain("p95");
    expect(verdict.diagnostics.anchorsFound).not.toContain("p95-latenz");
  });

  test("German Perovskit query against English doc is cross-lingual and abstains false", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Warum verlieren Perovskit-Solarzellen schnell an Leistung?",
        candidates: [
          candidate(
            "c1",
            "Perovskite solar cells degrade under humidity unless encapsulated with an oxide layer.",
            0.5,
            { denseScore: 0.5, rerankScore: 0.1, ftsHit: false },
          ),
        ],
        ftsTotalCandidates: 0,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.crossLingualDetected).toBe(true);
  });

  test("cross-lingual detection inspects all top-3 candidates, not only rank 1", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Warum verlieren Perovskit-Solarzellen schnell an Leistung?",
        candidates: [
          candidate("c1", "Unrelated English distractor about bicycles.", 0.62, {
            denseScore: 0.62,
            rerankScore: 0.3,
            ftsHit: true,
          }),
          candidate(
            "c2",
            "Perovskite solar cells degrade under humidity unless encapsulated with an oxide layer.",
            0.58,
            { denseScore: 0.58, rerankScore: 0.2, ftsHit: true },
          ),
        ],
        ftsTotalCandidates: 2,
      }),
    );
    expect(verdict.diagnostics.crossLingualDetected).toBe(true);
    expect(verdict.abstain).toBe(false);
  });

  test("imperative lead 'Compare' is not merged into the proper phrase", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Compare Aurora Payments with team-core ownership",
        candidates: [
          candidate("c1", "Aurora Payments is owned by team-core.", 0.64, {
            denseScore: 0.64,
            rerankScore: 0.4,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.anchorsFound).toContain("aurora payments");
    expect(verdict.diagnostics.anchorsFound).not.toContain("compare aurora payments");
  });

  test("single-candidate rerank score 0.86 rescues a low-dense match", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "How is the inspection scheduled?",
        candidates: [
          candidate("c1", "The inspection is scheduled every 60 days.", 0.5, {
            denseScore: 0.5,
            rerankScore: 0.86,
            ftsHit: false,
          }),
        ],
        ftsTotalCandidates: 0,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("NaN scores are sanitized to 0 and never leak into diagnostics", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What does compliance rule DSGVO-17 require for EU tenant data?",
        candidates: [
          candidate(
            "c1",
            "Compliance rule DSGVO-17: EU tenant data must remain in the Frankfurt region.",
            Number.NaN,
            {
              score: Number.NaN,
              denseScore: Number.NaN,
              rerankScore: Number.NaN,
              ftsHit: true,
            },
          ),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(Number.isFinite(verdict.diagnostics.topDense)).toBe(true);
    expect(verdict.diagnostics.topDense).toBe(0);
    expect(verdict.diagnostics.topRerank).toBe(0);
    expect(Number.isFinite(verdict.diagnostics.topRerank ?? Number.NaN)).toBe(true);
  });

  test("NaN scores on an OOD query abstain cleanly with finite diagnostics", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Quokka sourdough hydration?",
        candidates: [
          candidate("c1", "Unrelated document.", Number.NaN, {
            score: Number.NaN,
            denseScore: Number.NaN,
            rerankScore: Number.NaN,
            ftsHit: false,
          }),
        ],
        ftsTotalCandidates: 0,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("ungrounded_dense_ood");
    expect(verdict.diagnostics.topDense).toBe(0);
    expect(verdict.diagnostics.topRerank).toBe(0);
  });

  test("empty query and empty candidates return clean ungrounded_dense_ood", () => {
    const emptyQuery = evaluateAbstentionGate(
      baseInput({
        query: "",
        candidates: [candidate("c1", "Some document.", 0.9, { denseScore: 0.9, ftsHit: true })],
        ftsTotalCandidates: 1,
      }),
    );
    expect(emptyQuery.abstain).toBe(true);
    expect(emptyQuery.reason).toBe("ungrounded_dense_ood");

    const emptyCandidates = evaluateAbstentionGate(
      baseInput({
        query: "What is the SLA for Orion-9?",
        candidates: [],
        calibratedEmbedder: false,
        ftsTotalCandidates: 0,
      }),
    );
    expect(emptyCandidates.abstain).toBe(true);
    expect(emptyCandidates.reason).toBe("ungrounded_dense_ood");
  });
});

describe("reviewer regressions — true abstentions", () => {
  test("Cinderworks Cloud vs Cinderworks Analytics abstains near_homonym_mismatch", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Which team owns the Cinderworks Cloud Amber queue?",
        candidates: [
          candidate("c1", "Cinderworks Analytics owns the Amber queue.", 0.6, {
            denseScore: 0.6,
            rerankScore: 0.3,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("near_homonym_mismatch");
  });

  test("Equinox portal vs Solstice portal abstains missing_entity_anchor even with fts hits", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "How often does the Equinox portal rotate certificates?",
        candidates: [
          candidate("c1", "The Solstice portal rotates certificates every 30 days.", 0.55, {
            denseScore: 0.55,
            rerankScore: 0.2,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 3,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("missing_entity_anchor");
  });

  test("strict code splitting keeps DSGVO-17 as the code and ignores the noun suffix", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Was verlängert die DSGVO-17-Prüfung?",
        candidates: [
          candidate(
            "c1",
            "Aufbewahrung: Die Frankfurt-Evidenz wird nach 400 Tagen krypto-geschreddert; ein Legal Hold der DSGVO-17-Prüfung verlängert die Frist.",
            0.65,
            { denseScore: 0.65, rerankScore: 0.5, ftsHit: true },
          ),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
    expect(verdict.diagnostics.anchorsFound).toContain("dsgvo-17");
    expect(verdict.diagnostics.anchorsFound).not.toContain("dsgvo-17-prüfung");
  });
});

describe("final review regressions — multi-hop and target precision", () => {
  test("pure multi-hop detector recognizes relative/conditional clauses", () => {
    expect(
      isMultiHopOrClauseQuery("Which compliance rule applies to the region that receives Meridian replicas?"),
    ).toBe(true);
    expect(
      isMultiHopOrClauseQuery("Which team and pager should be used when the Meridian database fails?"),
    ).toBe(true);
    expect(
      isMultiHopOrClauseQuery("Who owns the database that the Atlas gateway writes into?"),
    ).toBe(true);
    expect(
      isMultiHopOrClauseQuery("What is the budget for the Harborlight Bridge inspection?"),
    ).toBe(false);
    expect(isMultiHopOrClauseQuery("Which database engine does the Copperfin deploy train use?")).toBe(
      false,
    );
  });

  test("q21 multi-hop query with absent hop-2 entity does not abstain", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Which compliance rule applies to the region that receives Meridian replicas?",
        candidates: [
          candidate(
            "ev_en_compliance_dsgvo17",
            "Compliance rule DSGVO-17: EU tenant data must remain in the Frankfurt region and be erased within 30 days of a verified deletion request.",
            0.58,
            { denseScore: 0.58, rerankScore: 0.3, ftsHit: true },
          ),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("q22 multi-hop query against ev_en_escalation alone at 0.58/0.3 does not abstain", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Which team and pager should be used when the Meridian database fails?",
        candidates: [
          candidate(
            "ev_en_escalation",
            "Escalation: the payments team escalates Meridian outages to the platform on-call through the Atlantis pager.",
            0.58,
            { denseScore: 0.58, rerankScore: 0.3, ftsHit: true },
          ),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("q28 multi-hop query with absent Atlas entity does not abstain", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Who owns the database that the Atlas gateway writes into?",
        candidates: [
          candidate(
            "ev_en_service_catalog",
            "Service catalog: the Meridian database belongs to the payments team; its owner principal is human:payments-lead.",
            0.58,
            { denseScore: 0.58, rerankScore: 0.3, ftsHit: true },
          ),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("IL-6 query against Interleukin-6 plus an IL-8 mention does not abstain", () => {
    for (const [dense, rerank] of [
      [0.78, 0.72],
      [0.6, 0.72],
    ] as const) {
      const verdict = evaluateAbstentionGate(
        baseInput({
          query: "What does IL-6 blockade reduce in autoimmune disease?",
          candidates: [
            candidate(
              "c1",
              "Interleukin-6 signaling drives inflammation, while IL-8 recruits neutrophils.",
              dense,
              { denseScore: dense, rerankScore: rerank, ftsHit: true },
            ),
          ],
          ftsTotalCandidates: 1,
        }),
      );
      expect(verdict.abstain).toBe(false);
    }
  });

  test("'New York' against 'New laws' does not falsely trigger near_homonym_mismatch", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What is the population of New York?",
        candidates: [
          candidate("c1", "New laws require all vehicles to be registered locally.", 0.75, {
            denseScore: 0.75,
            rerankScore: 0.7,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("Orion-9 vs Orion-7 still abstains across languages (numeric version differs)", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Was ist die SLA für Orion-9?",
        candidates: [
          candidate("c1", "Orion-7 has 99.9% SLA.", 0.6, {
            denseScore: 0.6,
            rerankScore: 0.45,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(true);
    expect(verdict.reason).toBe("near_homonym_mismatch");
  });

  test("signature algorithm query against Marlin docs at 0.52/0.15 does not abstain", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "Which signature algorithm does Marlin authentication use for session tokens?",
        candidates: [
          candidate(
            "ev_ans_09",
            "The Marlin authentication service signs session tokens with Ed25519.",
            0.52,
            { denseScore: 0.52, rerankScore: 0.15, ftsHit: true },
          ),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.abstain).toBe(false);
  });

  test("negative controls: unsupported premises at 0.52/0.15 abstain", () => {
    const cases: Array<{ query: string; content: string }> = [
      {
        query: "What is the budget for the Harborlight Bridge inspection?",
        content: "The Harborlight Bridge inspection is scheduled every 60 days.",
      },
      {
        query: "How many engineers work on the Nimbus-4 billing service?",
        content: "The Nimbus-4 billing service targets a p95 latency of 180 milliseconds.",
      },
      {
        query: "Which database engine does the Copperfin deploy train use?",
        content: "The Copperfin deploy train is currently named marigold.",
      },
      {
        query: "Which auditor certified compliance rule GLASS-12?",
        content:
          "Compliance rule GLASS-12 requires audit exports to be stored in the Reykjavik region.",
      },
    ];
    for (const item of cases) {
      const verdict = evaluateAbstentionGate(
        baseInput({
          query: item.query,
          candidates: [
            candidate("c1", item.content, 0.52, {
              denseScore: 0.52,
              rerankScore: 0.15,
              ftsHit: true,
            }),
          ],
          ftsTotalCandidates: 1,
        }),
      );
      expect(verdict.abstain).toBe(true);
      expect(verdict.reason).toBe("insufficient_premise_support");
    }
  });
});

describe("diagnostics and purity", () => {
  test("exposes anchors and scores without environment access", () => {
    const verdict = evaluateAbstentionGate(
      baseInput({
        query: "What is the SLA for Orion-9?",
        candidates: [
          candidate("c1", "Orion-7 has 99.9% SLA.", 0.6, {
            denseScore: 0.6,
            rerankScore: 0.45,
            ftsHit: true,
          }),
        ],
        ftsTotalCandidates: 1,
      }),
    );
    expect(verdict.diagnostics.anchorsFound).toContain("orion-9");
    expect(verdict.diagnostics.topDense).toBe(0.6);
    expect(verdict.diagnostics.topRerank).toBe(0.45);
    expect(verdict.diagnostics.crossLingualDetected).toBe(false);
  });
});
