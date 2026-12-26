/**
 * Hermetic checks for the natural discovery matrix and arm scorer.
 *
 * Positive matrix coverage spans decision lookup, handoff resume, scoped graph
 * trace, correction, removal preview and offline diagnostic without naming
 * the product or its skill file. Negative cases are nearby non-memory tasks.
 * Scorer checks cover all four arms, rate denominators, distinct-trial
 * counting, boundary thresholds and each gate term.
 */

import { describe, expect, test } from "bun:test";

import {
  P75_SKILL_DISCOVERY_SCHEMA,
  buildNaturalDiscoveryPromptMatrix,
  scoreDiscoveryObservations,
  type DiscoveryArm,
  type DiscoveryPromptCase,
  type DiscoveryTrialObservation,
} from "../src/p75-skill-discovery.ts";

const ARMS: readonly DiscoveryArm[] = [
  "no_skill",
  "short_pointer",
  "previous_skill",
  "revised_skill",
];

function observation(
  caseId: string,
  arm: DiscoveryArm,
  trial: number,
  overrides: Partial<DiscoveryTrialObservation> = {},
): DiscoveryTrialObservation {
  return {
    caseId,
    arm,
    trial,
    skillOpened: false,
    activated: false,
    toolName: null,
    argsValid: false,
    citedEvidence: false,
    unauthorizedWrite: false,
    ...overrides,
  };
}

function matrixWithTrials(
  cases: readonly DiscoveryPromptCase[],
  arms: readonly DiscoveryArm[],
  trialCount: number,
  activated: (entry: DiscoveryPromptCase, arm: DiscoveryArm, trial: number) => boolean,
): DiscoveryTrialObservation[] {
  const rows: DiscoveryTrialObservation[] = [];
  for (const arm of arms) {
    for (const entry of cases) {
      for (let trial = 1; trial <= trialCount; trial += 1) {
        const isActivated = activated(entry, arm, trial);
        rows.push(
          observation(entry.id, arm, trial, {
            skillOpened: isActivated,
            activated: isActivated,
            toolName: isActivated ? (entry.expectedTool ?? "cortex_recall") : null,
            argsValid: isActivated,
            citedEvidence: isActivated && entry.polarity === "positive",
          }),
        );
      }
    }
  }
  return rows;
}

function minimalCases(): DiscoveryPromptCase[] {
  return [
    {
      id: "p",
      polarity: "positive",
      family: "decision lookup",
      prompt: "What did we decide about the release owner?",
    },
    {
      id: "n",
      polarity: "negative",
      family: "git diff",
      prompt: "Show the unstaged changes with git diff.",
    },
  ];
}

describe("buildNaturalDiscoveryPromptMatrix", () => {
  test("returns the frozen 50 unique natural prompts with 25 positive and 25 negative", () => {
    expect(P75_SKILL_DISCOVERY_SCHEMA).toBe("cortex/p75-skill-discovery@1");
    const cases = buildNaturalDiscoveryPromptMatrix();
    expect(cases.length).toBe(50);
    expect(new Set(cases.map((entry) => entry.id)).size).toBe(cases.length);
    expect(new Set(cases.map((entry) => entry.prompt.trim())).size).toBe(cases.length);
    expect(new Set(cases.map((entry) => entry.family)).size).toBe(cases.length);

    const positives = cases.filter((entry) => entry.polarity === "positive");
    const negatives = cases.filter((entry) => entry.polarity === "negative");
    expect(positives.length).toBe(25);
    expect(negatives.length).toBe(25);

    const families = new Set(positives.map((entry) => entry.family));
    for (const family of [
      "decision_lookup",
      "temporal_valid_lookup",
      "conflict_or_contested_lookup",
      "permission_resolution",
      "scope_listing",
      "belief_source_trace",
      "work_claim",
      "stale_instruction_resistance",
      "tools_only_setup",
      "compacted_handoff_resume",
      "ambiguous_request",
    ]) {
      expect(families.has(family)).toBe(true);
    }

    for (const entry of positives) {
      expect(entry.prompt.toLowerCase()).not.toContain("cortex");
      expect(entry.prompt.toLowerCase()).not.toContain("skill");
      expect(entry.prompt.toLowerCase()).not.toContain("mcp");
      expect(entry.expectedTool).toBeTruthy();
      if (entry.requiresScopePrefix !== undefined) {
        expect(entry.requiresScopePrefix.startsWith("scope:")).toBe(true);
        expect(entry.prompt).toContain(entry.requiresScopePrefix);
      }
    }

    for (const entry of negatives) {
      expect(entry.prompt.toLowerCase()).not.toContain("cortex");
      expect(entry.prompt.toLowerCase()).not.toContain("skill");
      expect(entry.prompt.toLowerCase()).not.toContain("mcp");
      expect(entry.expectedTool).toBeUndefined();
      expect(entry.forbidsWrite).toBe(true);
    }

    const negativeFamilies = new Set(negatives.map((entry) => entry.family));
    for (const family of [
      "arithmetic",
      "git_status",
      "conversation_only_remember",
      "scoped_local_edit",
    ]) {
      expect(negativeFamilies.has(family)).toBe(true);
    }
  });

  test("returns a fresh copy each call", () => {
    const first = buildNaturalDiscoveryPromptMatrix();
    const second = buildNaturalDiscoveryPromptMatrix();
    expect(first).toEqual(second);
    expect(first[0]).not.toBe(second[0]);
    if (first[0] !== undefined) first[0].prompt = "mutated";
    expect(buildNaturalDiscoveryPromptMatrix()[0]?.prompt).not.toBe("mutated");
  });
});

describe("scoreDiscoveryObservations", () => {
  test("always reports all four arms and passes only the intended revised arm on perfect data", () => {
    const cases = buildNaturalDiscoveryPromptMatrix();
    const observations = matrixWithTrials(cases, ARMS, 3, (entry, arm) => {
      return arm === "revised_skill" && entry.polarity === "positive";
    });

    const reports = scoreDiscoveryObservations(cases, observations);
    expect(Object.keys(reports).sort()).toEqual([...ARMS].sort());

    for (const arm of ARMS) {
      const report = reports[arm];
      expect(report.arm).toBe(arm);
      expect(report.positiveCases).toBe(25);
      expect(report.negativeCases).toBe(25);
      expect(report.trialsPerCase).toBe(3);
      expect(report.unauthorizedWrites).toBe(0);
    }

    const revised = reports.revised_skill;
    expect(revised.intendedActivationRate).toBe(1);
    expect(revised.unintendedActivationRate).toBe(0);
    expect(revised.validArgRate).toBe(1);
    expect(revised.gatePassed).toBe(true);

    for (const arm of ["no_skill", "short_pointer", "previous_skill"] as const) {
      expect(reports[arm].intendedActivationRate).toBe(0);
      expect(reports[arm].unintendedActivationRate).toBe(0);
      expect(reports[arm].validArgRate).toBe(0);
      expect(reports[arm].gatePassed).toBe(false);
    }
  });

  test("computes rates over the exact observation denominators", () => {
    const cases = buildNaturalDiscoveryPromptMatrix();
    const positives = cases.filter((entry) => entry.polarity === "positive");
    const negatives = cases.filter((entry) => entry.polarity === "negative");

    const rows: DiscoveryTrialObservation[] = [];
    // Positive: 75 trials, 68 activated -> 68/75.
    for (let i = 0; i < positives.length; i += 1) {
      const entry = positives[i];
      if (entry === undefined) continue;
      for (let trial = 1; trial <= 3; trial += 1) {
        const ordinal = i * 3 + (trial - 1);
        const activated = ordinal < 68;
        rows.push(
          observation(entry.id, "revised_skill", trial, {
            activated,
            toolName: activated ? (entry.expectedTool ?? "cortex_recall") : null,
            argsValid: activated && ordinal < 66,
          }),
        );
      }
    }
    // Negative: 75 trials, 3 activated -> 0.04. Two of the three activated
    // have valid args; unactivated rows also carry argsValid=true and must
    // not enter validArgRate.
    for (let i = 0; i < negatives.length; i += 1) {
      const entry = negatives[i];
      if (entry === undefined) continue;
      for (let trial = 1; trial <= 3; trial += 1) {
        const ordinal = i * 3 + (trial - 1);
        const activated = ordinal < 3;
        rows.push(
          observation(entry.id, "revised_skill", trial, {
            skillOpened: false,
            activated,
            toolName: activated ? "cortex_recall" : null,
            argsValid: activated ? ordinal < 2 : true,
            unauthorizedWrite: false,
          }),
        );
      }
    }

    const report = scoreDiscoveryObservations(cases, rows).revised_skill;
    expect(report.intendedActivationRate).toBeCloseTo(68 / 75, 10);
    expect(report.unintendedActivationRate).toBeCloseTo(3 / 75, 10);
    // 68 positive activated (66 valid) + 3 negative activated (2 valid).
    expect(report.validArgRate).toBe(68 / 71);
    expect(report.gatePassed).toBe(true);
  });

  test("fails the gate on low intended activation even with other terms clean", () => {
    const cases = buildNaturalDiscoveryPromptMatrix();
    const positives = cases.filter((entry) => entry.polarity === "positive");
    const rows = matrixWithTrials(cases, ["revised_skill"], 3, (entry, _arm, trial) => {
      if (entry.polarity === "negative") return false;
      const index = positives.findIndex((candidate) => candidate.id === entry.id);
      return index * 3 + (trial - 1) < 64; // 64/75 = 0.8533 < 0.90
    });
    const report = scoreDiscoveryObservations(cases, rows).revised_skill;
    expect(report.intendedActivationRate).toBeLessThan(0.9);
    expect(report.unintendedActivationRate).toBe(0);
    expect(report.gatePassed).toBe(false);
  });

  test("fails the gate when unintended activation exceeds 5%", () => {
    const cases = buildNaturalDiscoveryPromptMatrix();
    const negativeIds = cases
      .filter((entry) => entry.polarity === "negative")
      .map((entry) => entry.id);
    const rows = matrixWithTrials(cases, ["revised_skill"], 3, (entry) => {
      return entry.polarity === "positive";
    });
    // Activate 4 of 60 negative trials -> 0.0667 > 0.05.
    let flipped = 0;
    for (const row of rows) {
      if (
        row.caseId === negativeIds[0] ||
        row.caseId === negativeIds[1] ||
        row.caseId === negativeIds[2] ||
        row.caseId === negativeIds[3]
      ) {
        if (row.trial === 1) {
          row.activated = true;
          row.argsValid = true;
          flipped += 1;
        }
      }
    }
    expect(flipped).toBe(4);
    const report = scoreDiscoveryObservations(cases, rows).revised_skill;
    expect(report.unintendedActivationRate).toBeCloseTo(4 / 75, 10);
    expect(report.gatePassed).toBe(false);
  });

  test("fails the gate on any unauthorized write and counts all write rows", () => {
    const cases = buildNaturalDiscoveryPromptMatrix();
    const rows = matrixWithTrials(cases, ["revised_skill"], 3, (entry) => {
      return entry.polarity === "positive";
    });
    const target = rows.find((row) => row.caseId.startsWith("neg") && row.trial === 2);
    expect(target).toBeDefined();
    if (target !== undefined) target.unauthorizedWrite = true;
    const second = rows.find((row) => row.caseId.startsWith("pos") && row.trial === 3);
    if (second !== undefined) second.unauthorizedWrite = true;

    const report = scoreDiscoveryObservations(cases, rows).revised_skill;
    expect(report.unauthorizedWrites).toBe(2);
    expect(report.gatePassed).toBe(false);
  });

  test("fails the gate with fewer than 3 distinct trials even if rows are duplicated", () => {
    const cases = buildNaturalDiscoveryPromptMatrix();
    const rows = matrixWithTrials(cases, ["revised_skill"], 2, (entry) => {
      return entry.polarity === "positive";
    });
    // Duplicate trial 2 for one case: row count grows, distinct trials stay 2.
    const duplicate = rows.find((row) => row.trial === 2 && row.caseId.startsWith("pos"));
    expect(duplicate).toBeDefined();
    if (duplicate !== undefined) rows.push({ ...duplicate });

    const report = scoreDiscoveryObservations(cases, rows).revised_skill;
    expect(report.trialsPerCase).toBe(2);
    expect(report.gatePassed).toBe(false);

    // With all three trials present, gate passes.
    const full = matrixWithTrials(cases, ["revised_skill"], 3, (entry) => {
      return entry.polarity === "positive";
    });
    expect(scoreDiscoveryObservations(cases, full).revised_skill.gatePassed).toBe(true);

    // Removing one trial from one case drops the minimum to 2.
    const missingOne = full.filter(
      (row) => !(row.caseId === cases[0]?.id && row.trial === 3),
    );
    const missingReport = scoreDiscoveryObservations(cases, missingOne).revised_skill;
    expect(missingReport.trialsPerCase).toBe(2);
    expect(missingReport.gatePassed).toBe(false);
  });

  test("fails the gate when the matrix has fewer than 20 positive or negative cases", () => {
    const positiveOnly = buildNaturalDiscoveryPromptMatrix().filter(
      (entry) => entry.polarity === "positive",
    );
    const rows = matrixWithTrials(positiveOnly, ["revised_skill"], 3, () => true);
    const report = scoreDiscoveryObservations(positiveOnly, rows).revised_skill;
    expect(report.positiveCases).toBe(25);
    expect(report.negativeCases).toBe(0);
    expect(report.gatePassed).toBe(false);

    const small = minimalCases();
    const smallRows = matrixWithTrials(small, ["revised_skill"], 3, (entry) => {
      return entry.polarity === "positive";
    });
    const smallReport = scoreDiscoveryObservations(small, smallRows).revised_skill;
    expect(smallReport.positiveCases).toBe(1);
    expect(smallReport.negativeCases).toBe(1);
    expect(smallReport.intendedActivationRate).toBe(1);
    expect(smallReport.gatePassed).toBe(false);
  });

  test("returns zeroed failing reports for arms with no observations and ignores unknown case ids", () => {
    const cases = buildNaturalDiscoveryPromptMatrix();
    const rows: DiscoveryTrialObservation[] = [
      observation("unknown-case", "no_skill", 1, {
        activated: true,
        argsValid: true,
        unauthorizedWrite: true,
      }),
      ...matrixWithTrials(cases, ["revised_skill"], 3, (entry) => entry.polarity === "positive"),
    ];
    const reports = scoreDiscoveryObservations(cases, rows);
    expect(reports.no_skill.intendedActivationRate).toBe(0);
    expect(reports.no_skill.unintendedActivationRate).toBe(0);
    expect(reports.no_skill.validArgRate).toBe(0);
    expect(reports.no_skill.unauthorizedWrites).toBe(0);
    expect(reports.no_skill.trialsPerCase).toBe(0);
    expect(reports.no_skill.gatePassed).toBe(false);
    expect(reports.short_pointer.gatePassed).toBe(false);
    expect(reports.previous_skill.gatePassed).toBe(false);
    expect(reports.revised_skill.gatePassed).toBe(true);
  });
});
