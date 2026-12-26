import { describe, expect, test } from "bun:test";

import {
  P81_INDEPENDENCE_SCHEMA,
  deduplicateCorrelatedOutcomes,
  type OutcomeObservation,
} from "../src/p81-outcome-independence.ts";

function obs(
  overrides: Partial<OutcomeObservation> & Pick<OutcomeObservation, "observationId">,
): OutcomeObservation {
  return {
    agentId: "agent-a",
    ownerClusterId: "owner-a",
    rootId: "root-a",
    sessionId: "session-a",
    taskFamily: "family-a",
    outcome: "success",
    ...overrides,
  };
}

describe("outcome independence clustering", () => {
  test("schema constant is exported", () => {
    expect(P81_INDEPENDENCE_SCHEMA).toBe("cortex/p81-outcome-independence@1");
  });

  test("deduplicates correlated observations into one cluster and one origin", () => {
    const report = deduplicateCorrelatedOutcomes([
      obs({ observationId: "o1" }),
      obs({ observationId: "o2" }),
      obs({ observationId: "o3", outcome: "failure" }),
    ]);

    expect(report.schema).toBe(P81_INDEPENDENCE_SCHEMA);
    expect(report.rawObservationCount).toBe(3);
    expect(report.deduplicatedClusterCount).toBe(1);
    expect(report.independentOriginCount).toBe(1);
    expect(report.distinctOwners).toEqual(["owner-a"]);
    expect(report.distinctRoots).toEqual(["root-a"]);
    expect(report.meetsIndependenceFloor).toBe(false);
    expect(report.correlatedInflationBlocked).toBe(true);
  });

  test("separates observations that differ by owner, root, session or task family", () => {
    const report = deduplicateCorrelatedOutcomes([
      obs({ observationId: "o1" }),
      obs({ observationId: "o2", sessionId: "session-b" }),
      obs({ observationId: "o3", taskFamily: "family-b" }),
      obs({ observationId: "o4", rootId: "root-b" }),
      obs({ observationId: "o5", ownerClusterId: "owner-b" }),
    ]);

    expect(report.rawObservationCount).toBe(5);
    expect(report.deduplicatedClusterCount).toBe(5);
    expect(report.independentOriginCount).toBe(2);
    expect(report.distinctOwners).toEqual(["owner-a", "owner-b"]);
    expect(report.distinctRoots).toEqual(["root-a", "root-b"]);
    expect(report.meetsIndependenceFloor).toBe(true);
    expect(report.correlatedInflationBlocked).toBe(true);
  });

  test("blocks inflation when one owner's evidence is repeated under many agents", () => {
    const report = deduplicateCorrelatedOutcomes([
      obs({ observationId: "o1", agentId: "agent-1" }),
      obs({ observationId: "o2", agentId: "agent-2" }),
      obs({ observationId: "o3", agentId: "agent-3" }),
      obs({ observationId: "o4", agentId: "agent-4" }),
      obs({ observationId: "o5", agentId: "agent-5" }),
    ]);

    expect(report.rawObservationCount).toBe(5);
    expect(report.distinctOwners).toEqual(["owner-a"]);
    expect(report.distinctRoots).toEqual(["root-a"]);
    expect(report.independentOriginCount).toBe(1);
    expect(report.meetsIndependenceFloor).toBe(false);
    expect(report.correlatedInflationBlocked).toBe(true);
  });

  test("respects a custom minIndependentOrigins floor", () => {
    const observations = [
      obs({ observationId: "o1" }),
      obs({ observationId: "o2", ownerClusterId: "owner-b", rootId: "root-b" }),
    ];

    const strict = deduplicateCorrelatedOutcomes(observations, { minIndependentOrigins: 3 });
    expect(strict.independentOriginCount).toBe(2);
    expect(strict.meetsIndependenceFloor).toBe(false);

    const relaxed = deduplicateCorrelatedOutcomes(observations, { minIndependentOrigins: 2 });
    expect(relaxed.meetsIndependenceFloor).toBe(true);
  });

  test("handles empty observations and does not flag inflation when no repeats exist", () => {
    const empty = deduplicateCorrelatedOutcomes([]);
    expect(empty.rawObservationCount).toBe(0);
    expect(empty.deduplicatedClusterCount).toBe(0);
    expect(empty.independentOriginCount).toBe(0);
    expect(empty.distinctOwners).toEqual([]);
    expect(empty.distinctRoots).toEqual([]);
    expect(empty.meetsIndependenceFloor).toBe(false);
    expect(empty.correlatedInflationBlocked).toBe(false);

    const single = deduplicateCorrelatedOutcomes([obs({ observationId: "o1" })]);
    expect(single.rawObservationCount).toBe(1);
    expect(single.independentOriginCount).toBe(1);
    expect(single.correlatedInflationBlocked).toBe(false);
  });
});
