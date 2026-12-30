import { describe, expect, test } from "bun:test";
import {
  planEvidenceDerivationCascade,
  planWithdrawal,
  type PlannerBeliefView,
  type PlannerDerivationEdge,
  type PlannerEvidenceView,
  type WithdrawalReadView,
} from "../src/internal/withdrawal-planner-seam.ts";

const SCOPE = "scope:w109-lane5";

function fixture() {
  const evidence = new Map<string, PlannerEvidenceView>([
    ["p", { id: "p", seq: 1, scopeId: SCOPE, alive: true, metadataJson: null }],
    ["q", { id: "q", seq: 2, scopeId: SCOPE, alive: true, metadataJson: null }],
    [
      "c",
      {
        id: "c",
        seq: 3,
        scopeId: SCOPE,
        alive: true,
        metadataJson: JSON.stringify({ learning: { speakerId: "spk" }, keep: 1 }),
      },
    ],
    ["c2", { id: "c2", seq: 4, scopeId: SCOPE, alive: true, metadataJson: null }],
  ]);
  const belief = (id: string, seq: number, kind = "fact"): PlannerBeliefView => ({
    id,
    seq,
    scopeId: SCOPE,
    kind,
    standing: "proposed",
    expiredAt: null,
  });
  const beliefs = new Map<string, PlannerBeliefView>([
    ["bd", belief("bd", 5)],
    ["bd2", belief("bd2", 6)],
    ["bsum", belief("bsum", 7, "summary")],
    ["bkeep", belief("bkeep", 8)],
    ["bindep", belief("bindep", 9)],
  ]);
  const derivations: PlannerDerivationEdge[] = [
    { childId: "c", parentType: "evidence", parentId: "p" },
    { childId: "c", parentType: "evidence", parentId: "q" },
    { childId: "c2", parentType: "evidence", parentId: "c" },
    { childId: "bd", parentType: "evidence", parentId: "p" },
    { childId: "bd2", parentType: "belief", parentId: "bd" },
    { childId: "bkeep", parentType: "evidence", parentId: "p" },
    { childId: "bkeep", parentType: "belief", parentId: "bindep" },
    { childId: "bsum", parentType: "evidence", parentId: "p" },
    { childId: "bsum", parentType: "belief", parentId: "bindep" },
  ];
  const read: WithdrawalReadView = {
    evidence: (id) => evidence.get(id),
    belief: (id) => beliefs.get(id),
    derivations: () => derivations,
    scopeBeliefsBySeq: () => [...beliefs.values()].sort((a, b) => a.seq - b.seq),
  };
  return { read, derivations };
}

describe("w109 lane 5 withdrawal planner seam", () => {
  test("diamond evidence survives, chain retracts and beliefs/ancillary appear in stable order", () => {
    const { read } = fixture();
    // Forget only q: c still has live p.
    expect(
      planEvidenceDerivationCascade(read, SCOPE, ["q"]).derivedEvidenceIds,
    ).toEqual([]);
    // Forget both parents: c and chain c2 retract in seq order.
    expect(
      planEvidenceDerivationCascade(read, SCOPE, ["p", "q"]).derivedEvidenceIds,
    ).toEqual(["c", "c2"]);
    const plan = planWithdrawal({
      mode: "descendant",
      scopeId: SCOPE,
      now: 123,
      evidenceSeeds: ["q", "p"],
      beliefSeeds: [],
      read,
      tables: { hasSessionCaptureTurnsTable: true, hasLearningEventsTable: true },
    });
    expect(plan.evidenceWithdrawalOrder).toEqual(["q", "p", "c", "c2"]);
    expect(plan.beliefCascade.retractedBeliefIds).toEqual(["bd", "bsum", "bd2"]);
    expect(plan.beliefCascade.survivingIndependentIds).toEqual(["c", "bkeep", "c2"]);
    expect(plan.ancillaryScrubSteps.map((step) => step.kind)).toEqual([
      "scrub-capture-turn",
      "clear-learning-speaker",
      "scrub-capture-turn",
      "clear-learning-speaker",
      "scrub-capture-turn",
      "clear-learning-speaker",
      "scrub-evidence-learning-metadata",
      "scrub-capture-turn",
      "clear-learning-speaker",
    ]);
    const metadataStep = plan.ancillaryScrubSteps.find(
      (step) => step.kind === "scrub-evidence-learning-metadata",
    );
    expect(metadataStep).toMatchObject({ evidenceId: "c" });
    if (metadataStep?.kind === "scrub-evidence-learning-metadata") {
      expect(JSON.parse(metadataStep.metadataJson)).toEqual({ learning: {}, keep: 1 });
    }
  });

  test("scope mode excludes direct seeds and parentless rows from candidates; negative controls", () => {
    const { read } = fixture();
    const plan = planWithdrawal({
      mode: "scope",
      scopeId: SCOPE,
      now: 123,
      evidenceSeeds: ["p"],
      beliefSeeds: ["bd"],
      read,
      tables: { hasSessionCaptureTurnsTable: false, hasLearningEventsTable: false },
    });
    expect(plan.ancillaryScrubSteps).toEqual([]);
    expect(plan.beliefCascade.candidateBeliefIds).not.toContain("bd");
    expect(plan.beliefCascade.survivingIndependentIds).toEqual([]);
    expect(plan.beliefCascade.retractedBeliefIds).toEqual(["bd2", "bsum"]);
    // Parentless candidate is ignored in scope mode (still present in candidate list).
    expect(plan.beliefCascade.candidateBeliefIds).toContain("bindep");
    expect(plan.beliefCascade.retractedBeliefIds).not.toContain("bindep");
  });
});
