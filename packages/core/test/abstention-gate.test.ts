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
