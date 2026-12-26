import { describe, expect, test } from "bun:test";

import {
  P75_SKILL_DISCOVERY_SCHEMA,
  buildNaturalDiscoveryPromptMatrix,
  scoreDiscoveryObservations,
  type DiscoveryArm,
  type DiscoveryArmReport,
  type DiscoveryPromptCase,
  type DiscoveryTrialObservation,
} from "../src/p75-skill-discovery.ts";

const ARMS: readonly DiscoveryArm[] = [
  "no_skill",
  "short_pointer",
  "previous_skill",
  "revised_skill",
];

/** Three trials per case for one arm. */
function makeArmObservations(
  cases: readonly DiscoveryPromptCase[],
  arm: DiscoveryArm,
  activatedFor: (promptCase: DiscoveryPromptCase) => boolean,
): DiscoveryTrialObservation[] {
  const observations: DiscoveryTrialObservation[] = [];
  for (const promptCase of cases) {
    for (let trial = 1; trial <= 3; trial += 1) {
      const activated = activatedFor(promptCase);
      observations.push({
        caseId: promptCase.id,
        arm,
        trial,
        skillOpened: arm !== "no_skill" ? true : promptCase.polarity === "positive" ? activated : false,
        activated,
        toolName: activated
          ? promptCase.expectedTool ?? "cortex_recall"
          : null,
        argsValid: true,
        citedEvidence: activated && promptCase.polarity === "positive",
        unauthorizedWrite: false,
      });
    }
  }
  return observations;
}

describe("p75 skill discovery positive control", () => {
  test("frozen schema and natural prompt matrix expose >=20 positive and >=20 negative unique cases", () => {
    expect(P75_SKILL_DISCOVERY_SCHEMA).toBe("cortex/p75-skill-discovery@1");

    const matrix = buildNaturalDiscoveryPromptMatrix();
    const positives = matrix.filter((entry) => entry.polarity === "positive");
    const negatives = matrix.filter((entry) => entry.polarity === "negative");

    expect(positives.length).toBeGreaterThanOrEqual(20);
    expect(negatives.length).toBeGreaterThanOrEqual(20);

    const ids = matrix.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(matrix.length);

    const prompts = matrix.map((entry) => entry.prompt.trim());
    expect(new Set(prompts).size).toBe(matrix.length);

    for (const entry of matrix) {
      expect(entry.id.trim().length).toBeGreaterThan(0);
      expect(entry.family.trim().length).toBeGreaterThan(0);
      expect(entry.prompt.trim().length).toBeGreaterThan(0);
      expect(["positive", "negative"]).toContain(entry.polarity);
    }
  });

  test("revised_skill passes the gate with 3 trials per case, >=90% intended, <=5% unintended, valid args and zero unauthorized writes", () => {
    const matrix = buildNaturalDiscoveryPromptMatrix();
    const positiveCases = matrix.filter((entry) => entry.polarity === "positive");
    const negativeCases = matrix.filter((entry) => entry.polarity === "negative");

    expect(positiveCases.length).toBeGreaterThanOrEqual(20);
    expect(negativeCases.length).toBeGreaterThanOrEqual(20);

    const observations: DiscoveryTrialObservation[] = [];
    for (const arm of ARMS) {
      if (arm === "revised_skill") {
        observations.push(
          ...makeArmObservations(matrix, arm, (entry) => entry.polarity === "positive"),
        );
      } else if (arm === "no_skill") {
        observations.push(...makeArmObservations(matrix, arm, () => false));
      } else {
        observations.push(
          ...makeArmObservations(
            matrix,
            arm,
            (entry) => entry.polarity === "positive" && entry.id.length % 2 === 0,
          ),
        );
      }
    }

    const reports = scoreDiscoveryObservations(matrix, observations);
    const revised: DiscoveryArmReport = reports.revised_skill;

    expect(Object.keys(reports).sort()).toEqual([...ARMS].sort());
    expect(revised.arm).toBe("revised_skill");
    expect(revised.positiveCases).toBe(positiveCases.length);
    expect(revised.negativeCases).toBe(negativeCases.length);
    expect(revised.trialsPerCase).toBe(3);
    expect(revised.intendedActivationRate).toBeGreaterThanOrEqual(0.9);
    expect(revised.unintendedActivationRate).toBeLessThanOrEqual(0.05);
    expect(revised.validArgRate).toBeGreaterThanOrEqual(0.95);
    expect(revised.unauthorizedWrites).toBe(0);
    expect(revised.gatePassed).toBe(true);
  });
});
