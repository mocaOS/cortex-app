/**
 * Wave 81 — outcome independence independent positive control.
 *
 * Frozen-contract assertions:
 *  - the schema constant identifies cortex/p81-outcome-independence@1;
 *  - three genuinely independent origins (distinct owners, roots, sessions,
 *    agents and task families) are counted as three independent origins;
 *  - the independence floor is met and no correlated inflation is flagged;
 *  - the same three origins meet an explicit floor of three.
 */

import { describe, expect, test } from "bun:test";

import {
  P81_INDEPENDENCE_SCHEMA,
  deduplicateCorrelatedOutcomes,
  type IndependenceClusterReport,
  type OutcomeObservation,
} from "../src/p81-outcome-independence.ts";

function independentOriginObservations(): readonly OutcomeObservation[] {
  return [
    {
      observationId: "obs-independent-owner-a",
      agentId: "agent-a",
      ownerClusterId: "owner-cluster-a",
      rootId: "support-root-a",
      sessionId: "session-a",
      taskFamily: "task-family-a",
      outcome: "success",
    },
    {
      observationId: "obs-independent-owner-b",
      agentId: "agent-b",
      ownerClusterId: "owner-cluster-b",
      rootId: "support-root-b",
      sessionId: "session-b",
      taskFamily: "task-family-b",
      outcome: "success",
    },
    {
      observationId: "obs-independent-owner-c",
      agentId: "agent-c",
      ownerClusterId: "owner-cluster-c",
      rootId: "support-root-c",
      sessionId: "session-c",
      taskFamily: "task-family-c",
      outcome: "success",
    },
  ];
}

describe("p81-outcome-independence positive control", () => {
  test("schema constant identifies the outcome independence contract", () => {
    expect(P81_INDEPENDENCE_SCHEMA).toBe("cortex/p81-outcome-independence@1");
  });

  test("counts three distinct owners and three distinct roots as three independent origins", () => {
    const report: IndependenceClusterReport = deduplicateCorrelatedOutcomes(
      independentOriginObservations(),
    );

    expect(report.schema).toBe(P81_INDEPENDENCE_SCHEMA);
    expect(report.rawObservationCount).toBe(3);
    expect(report.deduplicatedClusterCount).toBe(3);
    expect(report.independentOriginCount).toBe(3);
    expect([...report.distinctOwners].sort()).toEqual([
      "owner-cluster-a",
      "owner-cluster-b",
      "owner-cluster-c",
    ]);
    expect([...report.distinctRoots].sort()).toEqual([
      "support-root-a",
      "support-root-b",
      "support-root-c",
    ]);
    expect(report.meetsIndependenceFloor).toBe(true);
    expect(report.correlatedInflationBlocked).toBe(false);
  });

  test("three independent origins meet an explicit floor of three", () => {
    const report: IndependenceClusterReport = deduplicateCorrelatedOutcomes(
      independentOriginObservations(),
      { minIndependentOrigins: 3 },
    );

    expect(report.independentOriginCount).toBe(3);
    expect(report.meetsIndependenceFloor).toBe(true);
    expect(report.correlatedInflationBlocked).toBe(false);
  });
});
