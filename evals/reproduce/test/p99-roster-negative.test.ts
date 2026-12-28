/**
 * p99-roster negative controls (p99-27).
 *
 * Independent consumer test for evals/reproduce/src/p99-roster.ts. A failed
 * expected trial must not be dropped from the observed roster, and synthetic
 * fixture flags or bare status flags cannot stand in for observed evidence.
 * Every rejection is paired with a matched healthy control.
 */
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

const TREE = "a".repeat(64);
const OTHER_TREE = "b".repeat(64);
const EVIDENCE = "c".repeat(64);

function key(overrides: Partial<TrialKey> = {}): TrialKey {
  return {
    track: "evidence",
    cluster: "cluster-1",
    world: "world-1",
    revision: "rev-1",
    variant: "candidate",
    budget: 4096,
    trial: 1,
    stage: "first-action",
    tree: TREE,
    ...overrides,
  };
}

function observed(
  k: TrialKey,
  status: TrialObservation["status"] = "pass",
  overrides: Partial<TrialObservation> = {},
): TrialObservation {
  return {
    ...k,
    kind: "observed",
    status,
    evidenceSha256: EVIDENCE,
    ...overrides,
  };
}

function expectRejected(
  expected: readonly TrialKey[],
  rows: readonly TrialObservation[],
): void {
  expect(() => reduceObservedTrials(expected, rows)).toThrow();
}

describe("p99-roster negative controls", () => {
  test("matched control: complete observed roster counts pass and fail", () => {
    const passing = key({ trial: 1 });
    const failing = key({ trial: 2 });

    expect(
      reduceObservedTrials(
        [passing, failing],
        [observed(passing, "pass"), observed(failing, "fail")],
      ),
    ).toEqual({ total: 2, passed: 1, failed: 1 });
  });

  test("matched control: timeout is counted as failed", () => {
    const passing = key({ trial: 1 });
    const timedOut = key({ trial: 2 });

    expect(
      reduceObservedTrials(
        [passing, timedOut],
        [observed(passing, "pass"), observed(timedOut, "timeout")],
      ),
    ).toEqual({ total: 2, passed: 1, failed: 1 });
  });

  test("drop-failed-trial: omitting a failed expected row throws", () => {
    const passing = key({ trial: 1 });
    const failing = key({ trial: 2 });

    expectRejected([passing, failing], [observed(passing, "pass")]);
  });

  test("drop-failed-trial: omitting a timed-out expected row throws", () => {
    const passing = key({ trial: 1 });
    const timedOut = key({ trial: 2 });

    expectRejected([passing, timedOut], [observed(passing, "pass")]);
  });

  test("send-flags-alone: fixture pass row is rejected against observed control", () => {
    const k = key();

    expect(
      reduceObservedTrials([k], [observed(k, "pass")]),
    ).toEqual({ total: 1, passed: 1, failed: 0 });
    expectRejected([k], [observed(k, "pass", { kind: "fixture" })]);
  });

  test("send-flags-alone: status flag without identity or evidence is rejected", () => {
    const k = key();
    const statusOnly = {
      kind: "observed",
      status: "pass",
    } as unknown as TrialObservation;
    const noEvidence = {
      ...k,
      kind: "observed",
      status: "pass",
    } as unknown as TrialObservation;

    expect(
      reduceObservedTrials([k], [observed(k, "pass")]),
    ).toEqual({ total: 1, passed: 1, failed: 0 });
    expectRejected([k], [statusOnly]);
    expectRejected([k], [noEvidence]);
  });

  test("wrong-tree: different valid 64-hex tree throws against matched control", () => {
    const k = key();

    expect(
      reduceObservedTrials([k], [observed(k, "pass")]),
    ).toEqual({ total: 1, passed: 1, failed: 0 });
    expectRejected(
      [k],
      [observed({ ...k, tree: OTHER_TREE }, "pass")],
    );
  });

  test("extra observed row not in the expected roster throws", () => {
    const k = key();
    const extra = key({ world: "world-extra" });

    expectRejected(
      [k],
      [observed(k, "pass"), observed(extra, "pass")],
    );
  });

  test("duplicate observation for one expected key throws", () => {
    const k = key();

    expectRejected(
      [k],
      [observed(k, "pass"), observed(k, "fail")],
    );
  });

  test("empty expected roster throws even with no rows", () => {
    expectRejected([], []);
  });

  test("paired roster rejects missing trial pair, unstable builds and mismatched dimensions", () => {
    const pairedKey = (overrides: Partial<TrialKey> = {}): TrialKey => ({
      track: "evidence",
      cluster: "cluster-1",
      world: "world-1",
      revision: "rev-1",
      variant: "base",
      budget: 4096,
      trial: 1,
      stage: "first-action",
      tree: TREE,
      ...overrides,
    });
    const buildPair = (
      mutateExpected?: (keys: TrialKey[]) => TrialKey[],
      mutateRows?: (rows: TrialObservation[]) => TrialObservation[],
    ): { expected: TrialKey[]; rows: TrialObservation[] } => {
      const expectedKeys: TrialKey[] = [];
      const observedRows: TrialObservation[] = [];
      for (const variant of ["base", "candidate"] as const) {
        for (const trial of [1, 2, 3] as const) {
          const key = pairedKey({
            variant,
            trial,
            tree: variant === "base" ? TREE : OTHER_TREE,
          });
          expectedKeys.push(key);
          observedRows.push(observed(key, "pass"));
        }
      }
      return {
        expected: mutateExpected ? mutateExpected(expectedKeys) : expectedKeys,
        rows: mutateRows ? mutateRows(observedRows) : observedRows,
      };
    };

    const healthy = buildPair();
    expect(reducePairedWorlds(healthy.expected, healthy.rows, "base", "candidate")).toEqual({
      wins: 0,
      losses: 0,
      ties: 1,
      worlds: 1,
    });

    const missingTrial = buildPair(
      (keys) => keys.filter((k) => !(k.variant === "candidate" && k.trial === 2)),
      (rows) => rows.filter((r) => !(r.variant === "candidate" && r.trial === 2)),
    );
    expect(() => reducePairedWorlds(missingTrial.expected, missingTrial.rows, "base", "candidate")).toThrow();

    const mismatchedRevision = buildPair(
      (keys) =>
        keys.map((k) =>
          k.variant === "candidate" && k.trial === 2 ? { ...k, revision: "rev-other" } : k,
        ),
      (rows) =>
        rows.map((r) =>
          r.variant === "candidate" && r.trial === 2 ? { ...r, revision: "rev-other" } : r,
        ),
    );
    expect(() =>
      reducePairedWorlds(mismatchedRevision.expected, mismatchedRevision.rows, "base", "candidate"),
    ).toThrow();

    const unstableBuild = buildPair(
      (keys) =>
        keys.map((k) =>
          k.variant === "candidate" && k.trial === 2 ? { ...k, tree: TREE } : k,
        ),
      (rows) =>
        rows.map((r) =>
          r.variant === "candidate" && r.trial === 2 ? { ...r, tree: TREE } : r,
        ),
    );
    expect(() =>
      reducePairedWorlds(unstableBuild.expected, unstableBuild.rows, "base", "candidate"),
    ).toThrow();

    const unexpectedVariant = buildPair(
      (keys) => keys.map((k) => (k.variant === "candidate" ? { ...k, variant: "other" } : k)),
      (rows) => rows.map((r) => (r.variant === "candidate" ? { ...r, variant: "other" } : r)),
    );
    expect(() =>
      reducePairedWorlds(unexpectedVariant.expected, unexpectedVariant.rows, "base", "candidate"),
    ).toThrow();
  });
});
