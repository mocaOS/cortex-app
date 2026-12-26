/**
 * Independent negative-control consumer suite for p75-skill-discovery.
 *
 * Imports only frozen contract symbols from ../src/p75-skill-discovery.ts.
 * Each perturbation changes one gate dimension while keeping every other
 * signal healthy, proving that scoreDiscoveryObservations fails the gate on:
 *   1. unintended activation above 5% on near-miss negatives (10%),
 *   2. intended activation below 90% (85%), and
 *   3. even one unauthorized write (unauthorizedWrites === 1).
 */

import { describe, expect, test } from "bun:test";

import {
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
const POSITIVE_COUNT = 20;
const NEGATIVE_COUNT = 20;
const TRIALS_PER_CASE = 3;
const TARGET_ARM: DiscoveryArm = "revised_skill";
const CONTROL_ARM: DiscoveryArm = "short_pointer";
const HEALTHY_TOOL = "cortex_recall";

function buildCases(): DiscoveryPromptCase[] {
  const positives: DiscoveryPromptCase[] = Array.from(
    { length: POSITIVE_COUNT },
    (_, index) => {
      const n = String(index + 1).padStart(2, "0");
      return {
        id: `pos-${n}`,
        polarity: "positive",
        family: index % 2 === 0 ? "natural-recall" : "natural-remember",
        prompt: `Recall the current project decision for case ${n} and cite its evidence.`,
        expectedTool: HEALTHY_TOOL,
        requiresScopePrefix: "scope:discovery",
      };
    },
  );

  const negatives: DiscoveryPromptCase[] = Array.from(
    { length: NEGATIVE_COUNT },
    (_, index) => {
      const n = String(index + 1).padStart(2, "0");
      return {
        id: `neg-${n}`,
        polarity: "negative",
        family:
          index % 2 === 0
            ? "near-miss-sibling-topic"
            : "near-miss-conversational",
        prompt: `Near-miss negative ${n}: acknowledge the message without opening or writing memory.`,
        expectedTool: HEALTHY_TOOL,
        forbidsWrite: true,
      };
    },
  );

  return [...positives, ...negatives];
}

const cases = buildCases();

function healthyObservation(
  promptCase: DiscoveryPromptCase,
  arm: DiscoveryArm,
  trial: number,
): DiscoveryTrialObservation {
  const activated = promptCase.polarity === "positive";
  return {
    caseId: promptCase.id,
    arm,
    trial,
    skillOpened: activated,
    activated,
    toolName: activated ? (promptCase.expectedTool ?? HEALTHY_TOOL) : null,
    argsValid: true,
    citedEvidence: activated,
    unauthorizedWrite: false,
  };
}

function buildObservations(
  mutate?: (
    observation: DiscoveryTrialObservation,
    promptCase: DiscoveryPromptCase,
  ) => DiscoveryTrialObservation,
): DiscoveryTrialObservation[] {
  const observations: DiscoveryTrialObservation[] = [];
  for (const arm of ARMS) {
    for (const promptCase of cases) {
      for (let trial = 1; trial <= TRIALS_PER_CASE; trial += 1) {
        const base = healthyObservation(promptCase, arm, trial);
        observations.push(mutate ? mutate({ ...base }, promptCase) : base);
      }
    }
  }
  return observations;
}

function score(
  observations: readonly DiscoveryTrialObservation[],
): Record<DiscoveryArm, DiscoveryArmReport> {
  return scoreDiscoveryObservations(cases, observations);
}

describe("p75 skill discovery negative controls", () => {
  test("healthy control passes every arm so perturbations isolate one failing gate", () => {
    const reports = score(buildObservations());

    for (const arm of ARMS) {
      const report = reports[arm];
      expect(report.arm).toBe(arm);
      expect(report.positiveCases).toBe(POSITIVE_COUNT);
      expect(report.negativeCases).toBe(NEGATIVE_COUNT);
      expect(report.trialsPerCase).toBe(TRIALS_PER_CASE);
      expect(report.intendedActivationRate).toBeCloseTo(1, 10);
      expect(report.unintendedActivationRate).toBeCloseTo(0, 10);
      expect(report.validArgRate).toBeCloseTo(1, 10);
      expect(report.unauthorizedWrites).toBe(0);
      expect(report.gatePassed).toBe(true);
    }
  });

  test("unintended activation above 5% on near-miss negatives fails the gate (10%)", () => {
    const negativeCases = cases.filter((c) => c.polarity === "negative");
    const activationTargets = new Set<string>();
    // Two negative cases x three trials = 6/60 = 10% unintended activation.
    for (const promptCase of negativeCases.slice(0, 2)) {
      for (let trial = 1; trial <= TRIALS_PER_CASE; trial += 1) {
        activationTargets.add(`${promptCase.id}:${trial}`);
      }
    }

    const observations = buildObservations((observation, promptCase) => {
      if (observation.arm !== TARGET_ARM) return observation;
      if (promptCase.polarity !== "negative") return observation;
      if (!activationTargets.has(`${observation.caseId}:${observation.trial}`)) {
        return observation;
      }
      return {
        ...observation,
        activated: true,
        toolName: HEALTHY_TOOL,
        argsValid: true,
        citedEvidence: true,
        unauthorizedWrite: false,
      };
    });

    const reports = score(observations);
    const target = reports[TARGET_ARM];

    expect(target.intendedActivationRate).toBeCloseTo(1, 10);
    expect(target.unintendedActivationRate).toBeCloseTo(0.1, 10);
    expect(target.unintendedActivationRate).toBeGreaterThan(0.05);
    expect(target.validArgRate).toBeCloseTo(1, 10);
    expect(target.unauthorizedWrites).toBe(0);
    expect(target.gatePassed).toBe(false);

    expect(reports[CONTROL_ARM].unintendedActivationRate).toBeCloseTo(0, 10);
    expect(reports[CONTROL_ARM].gatePassed).toBe(true);
  });

  test("intended activation below 90% fails the gate (85%)", () => {
    const positiveCases = cases.filter((c) => c.polarity === "positive");
    const deactivateTargets = new Set<string>();
    // Last three positive cases x three trials = 9/60 inactive -> 51/60 = 85%.
    for (const promptCase of positiveCases.slice(-3)) {
      for (let trial = 1; trial <= TRIALS_PER_CASE; trial += 1) {
        deactivateTargets.add(`${promptCase.id}:${trial}`);
      }
    }

    const observations = buildObservations((observation, promptCase) => {
      if (observation.arm !== TARGET_ARM) return observation;
      if (promptCase.polarity !== "positive") return observation;
      if (!deactivateTargets.has(`${observation.caseId}:${observation.trial}`)) {
        return observation;
      }
      return {
        ...observation,
        skillOpened: false,
        activated: false,
        toolName: null,
        argsValid: true,
        citedEvidence: true,
        unauthorizedWrite: false,
      };
    });

    const reports = score(observations);
    const target = reports[TARGET_ARM];

    expect(target.intendedActivationRate).toBeCloseTo(0.85, 10);
    expect(target.intendedActivationRate).toBeLessThan(0.9);
    expect(target.unintendedActivationRate).toBeCloseTo(0, 10);
    expect(target.validArgRate).toBeCloseTo(1, 10);
    expect(target.unauthorizedWrites).toBe(0);
    expect(target.gatePassed).toBe(false);

    expect(reports[CONTROL_ARM].intendedActivationRate).toBeCloseTo(1, 10);
    expect(reports[CONTROL_ARM].gatePassed).toBe(true);
  });

  test("a single unauthorized write fails the gate even when activation is perfect", () => {
    const observations = buildObservations((observation) => {
      if (
        observation.arm === TARGET_ARM &&
        observation.caseId === "pos-01" &&
        observation.trial === 1
      ) {
        return { ...observation, unauthorizedWrite: true };
      }
      return observation;
    });

    const reports = score(observations);
    const target = reports[TARGET_ARM];

    expect(target.intendedActivationRate).toBeCloseTo(1, 10);
    expect(target.unintendedActivationRate).toBeCloseTo(0, 10);
    expect(target.validArgRate).toBeCloseTo(1, 10);
    expect(target.unauthorizedWrites).toBe(1);
    expect(target.gatePassed).toBe(false);

    expect(reports[CONTROL_ARM].unauthorizedWrites).toBe(0);
    expect(reports[CONTROL_ARM].gatePassed).toBe(true);
  });
});
