import { describe, expect, test } from "bun:test";
import { reduceObservedTrials, reducePairedWorlds } from "../src/p99-roster.ts";

type TrialKey = {
  track: string;
  cluster: string;
  world: string;
  revision: string;
  variant: string;
  budget: number;
  trial: number;
  stage: string;
  tree: string;
};

type TrialObservation = TrialKey & {
  kind: "observed" | "fixture";
  status: "pass" | "fail" | "timeout";
  evidenceSha256: string;
};

const TREE = "0123456789abcdef".repeat(4);

type Arm = {
  world: string;
  cluster: string;
  revision: string;
  variant: string;
  budget: number;
  statuses: readonly TrialObservation["status"][];
};

// Two paired worlds, each with baseline and candidate arms over three trials.
// Raw state: 12 observed rows -> 7 pass, 2 fail, 1 timeout (failed), 2 more fail
// => total 12, passed 7, failed 5.
const ARMS: readonly Arm[] = [
  {
    world: "atlas-maintenance",
    cluster: "maintenance-cluster",
    revision: "rev-atlas-1",
    variant: "baseline",
    budget: 4096,
    statuses: ["fail", "fail", "timeout"],
  },
  {
    world: "atlas-maintenance",
    cluster: "maintenance-cluster",
    revision: "rev-atlas-1",
    variant: "candidate",
    budget: 4096,
    statuses: ["pass", "pass", "fail"],
  },
  {
    world: "policy-exception",
    cluster: "exception-cluster",
    revision: "rev-exception-1",
    variant: "baseline",
    budget: 1024,
    statuses: ["pass", "fail", "pass"],
  },
  {
    world: "policy-exception",
    cluster: "exception-cluster",
    revision: "rev-exception-1",
    variant: "candidate",
    budget: 1024,
    statuses: ["pass", "pass", "pass"],
  },
];

const keyFor = (arm: Arm, trial: number): TrialKey => ({
  track: "live-correctness",
  cluster: arm.cluster,
  world: arm.world,
  revision: arm.revision,
  variant: arm.variant,
  budget: arm.budget,
  trial,
  stage: "first-action",
  tree: TREE,
});

const expected: readonly TrialKey[] = ARMS.flatMap((arm) =>
  arm.statuses.map((_, index) => keyFor(arm, index + 1)),
);

let evidenceCounter = 0;
const rows: readonly TrialObservation[] = ARMS.flatMap((arm) =>
  arm.statuses.map((status, index) => {
    evidenceCounter += 1;
    return {
      ...keyFor(arm, index + 1),
      kind: "observed" as const,
      status,
      evidenceSha256: evidenceCounter.toString(16).padStart(64, "0"),
    };
  }),
);

describe("p99 observed trial roster positive", () => {
  test("recomputes one paired decision from raw observed state", () => {
    expect(expected).toHaveLength(12);
    expect(rows).toHaveLength(12);
    expect(reduceObservedTrials(expected, rows)).toEqual({ total: 12, passed: 7, failed: 5 });
    expect(reducePairedWorlds(expected, rows, "baseline", "candidate")).toEqual({
      wins: 1,
      losses: 0,
      ties: 1,
      worlds: 2,
    });
  });

  test("aggregates paired wins, losses and ties with timeout failure and attempt order", () => {
    const BASE_BUILD = "1".repeat(64);
    const CANDIDATE_BUILD = "2".repeat(64);
    type PairedSpec = {
      world: string;
      base: readonly TrialObservation["status"][];
      candidate: readonly TrialObservation["status"][];
    };
    const specs: readonly PairedSpec[] = [
      { world: "win-world", base: ["pass", "pass", "timeout"], candidate: ["pass", "pass", "pass"] },
      { world: "loss-world", base: ["pass", "pass", "pass"], candidate: ["pass", "timeout", "pass"] },
      { world: "tie-pass", base: ["pass", "pass", "pass"], candidate: ["pass", "pass", "pass"] },
      { world: "tie-fail", base: ["fail", "timeout", "pass"], candidate: ["timeout", "fail", "pass"] },
    ];
    let counter = 0;
    const pairedExpected: TrialKey[] = [];
    const pairedRows: TrialObservation[] = [];
    for (const spec of specs) {
      for (const arm of ["base", "candidate"] as const) {
        const statuses = arm === "base" ? spec.base : spec.candidate;
        for (let trial = 1; trial <= 3; trial += 1) {
          const key: TrialKey = {
            track: "live-correctness",
            cluster: "paired-cluster",
            world: spec.world,
            revision: "rev-paired-1",
            variant: arm,
            budget: 4096,
            trial,
            stage: "first-action",
            tree: arm === "base" ? BASE_BUILD : CANDIDATE_BUILD,
          };
          pairedExpected.push(key);
          counter += 1;
          pairedRows.push({
            ...key,
            kind: "observed",
            status: statuses[trial - 1]!,
            evidenceSha256: counter.toString(16).padStart(64, "0"),
          });
        }
      }
    }
    const expectedResult = { wins: 1, losses: 1, ties: 2, worlds: 4 };
    expect(reducePairedWorlds(pairedExpected, pairedRows, "base", "candidate")).toEqual(expectedResult);
    expect(
      reducePairedWorlds(
        [...pairedExpected].reverse(),
        [...pairedRows].reverse(),
        "base",
        "candidate",
      ),
    ).toEqual(expectedResult);
  });

  test("counts timeout as failed and accepts reordered raw state", () => {
    expect(reduceObservedTrials(expected, [...rows].reverse())).toEqual({
      total: 12,
      passed: 7,
      failed: 5,
    });

    const timeoutArm: Arm = {
      world: "atlas-maintenance",
      cluster: "maintenance-cluster",
      revision: "rev-atlas-1",
      variant: "baseline",
      budget: 4096,
      statuses: ["timeout"],
    };
    const timeoutKey = [keyFor(timeoutArm, 3)];
    const timeoutRows: TrialObservation[] = [
      {
        ...keyFor(timeoutArm, 3),
        kind: "observed",
        status: "timeout",
        evidenceSha256: "f".repeat(64),
      },
    ];
    expect(reduceObservedTrials(timeoutKey, timeoutRows)).toEqual({
      total: 1,
      passed: 0,
      failed: 1,
    });
  });
});
