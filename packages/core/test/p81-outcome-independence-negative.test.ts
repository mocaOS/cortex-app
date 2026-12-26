/**
 * Independent negative/failure controls for outcome independence clustering.
 *
 * Imports only the frozen contract symbols from
 * "../src/p81-outcome-independence.ts".
 *
 * Failure mode under test: repeating ONE owner's evidence under five distinct
 * `agentId` values must not inflate independent support. The report must count
 * one independent origin, fail the default independence floor, and flag
 * correlated inflation as blocked even though five raw observations and five
 * distinct agents are present.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_INDEPENDENCE_SCHEMA,
  deduplicateCorrelatedOutcomes,
  type IndependenceClusterReport,
  type OutcomeObservation,
} from "../src/p81-outcome-independence.ts";

const OWNER = "owner:one";
const ROOT = "root:one";
const SESSION = "session:one";
const TASK_FAMILY = "task-family:one";

function repeatedOwnerObservations(): OutcomeObservation[] {
  return ["agent-a", "agent-b", "agent-c", "agent-d", "agent-e"].map(
    (agentId, index): OutcomeObservation => ({
      observationId: `obs:repeated-${index + 1}`,
      agentId,
      ownerClusterId: OWNER,
      rootId: ROOT,
      sessionId: SESSION,
      taskFamily: TASK_FAMILY,
      outcome: "success",
    }),
  );
}

describe("p81 outcome independence negative controls", () => {
  test("exports the frozen schema identifier", () => {
    expect(P81_INDEPENDENCE_SCHEMA).toBe("cortex/p81-outcome-independence@1");
  });

  test("five distinct agents repeating one owner's evidence yield one independent origin", () => {
    const observations = repeatedOwnerObservations();
    expect(observations).toHaveLength(5);
    expect(new Set(observations.map((o) => o.agentId)).size).toBe(5);

    const report: IndependenceClusterReport = deduplicateCorrelatedOutcomes(observations);

    expect(report.schema).toBe("cortex/p81-outcome-independence@1");
    expect(report.schema).toBe(P81_INDEPENDENCE_SCHEMA);
    expect(report.rawObservationCount).toBe(5);
    expect(report.deduplicatedClusterCount).toBe(1);
    expect(report.independentOriginCount).toBe(1);
    expect(report.distinctOwners).toEqual([OWNER]);
    expect(report.distinctRoots).toEqual([ROOT]);
    expect(report.meetsIndependenceFloor).toBe(false);
    expect(report.correlatedInflationBlocked).toBe(true);
  });

  test("agentId multiplicity never inflates the default independence floor", () => {
    // Default minIndependentOrigins is at least 2; one owner's five agent
    // labels cannot satisfy it.
    const observations = repeatedOwnerObservations();
    const defaultReport = deduplicateCorrelatedOutcomes(observations);

    expect(defaultReport.independentOriginCount).toBe(1);
    expect(defaultReport.meetsIndependenceFloor).toBe(false);
    expect(defaultReport.correlatedInflationBlocked).toBe(true);

    // Even when the explicit floor is 2 or 3, five agent ids collapse to one.
    for (const minIndependentOrigins of [2, 3, 5]) {
      const report = deduplicateCorrelatedOutcomes(observations, {
        minIndependentOrigins,
      });
      expect(report.independentOriginCount).toBe(1);
      expect(report.meetsIndependenceFloor).toBe(false);
      expect(report.correlatedInflationBlocked).toBe(true);
    }
  });

  test("distinct sessions and task families under one owner and root stay blocked as one origin", () => {
    const observations: OutcomeObservation[] = [
      {
        observationId: "obs:session-1",
        agentId: "agent-a",
        ownerClusterId: OWNER,
        rootId: ROOT,
        sessionId: "session:one",
        taskFamily: TASK_FAMILY,
        outcome: "success",
      },
      {
        observationId: "obs:session-2",
        agentId: "agent-b",
        ownerClusterId: OWNER,
        rootId: ROOT,
        sessionId: "session:two",
        taskFamily: "task-family:two",
        outcome: "success",
      },
      {
        observationId: "obs:session-3",
        agentId: "agent-c",
        ownerClusterId: OWNER,
        rootId: ROOT,
        sessionId: "session:three",
        taskFamily: "task-family:three",
        outcome: "failure",
      },
      {
        observationId: "obs:session-4",
        agentId: "agent-d",
        ownerClusterId: OWNER,
        rootId: ROOT,
        sessionId: "session:four",
        taskFamily: "task-family:four",
        outcome: "success",
      },
      {
        observationId: "obs:session-5",
        agentId: "agent-e",
        ownerClusterId: OWNER,
        rootId: ROOT,
        sessionId: "session:five",
        taskFamily: "task-family:five",
        outcome: "harm",
      },
    ];

    const report = deduplicateCorrelatedOutcomes(observations);

    expect(report.rawObservationCount).toBe(5);
    expect(report.distinctOwners).toEqual([OWNER]);
    expect(report.distinctRoots).toEqual([ROOT]);
    expect(report.independentOriginCount).toBe(1);
    expect(report.meetsIndependenceFloor).toBe(false);
    expect(report.correlatedInflationBlocked).toBe(true);
  });

  test("blocking still holds when the floor option is lowered to one origin", () => {
    const report = deduplicateCorrelatedOutcomes(repeatedOwnerObservations(), {
      minIndependentOrigins: 1,
    });

    // Floor pass is about origin count only; inflation from 5 raw rows to
    // 1 origin must still be reported as blocked.
    expect(report.independentOriginCount).toBe(1);
    expect(report.meetsIndependenceFloor).toBe(true);
    expect(report.correlatedInflationBlocked).toBe(true);
    expect(report.rawObservationCount).toBe(5);
  });
});
