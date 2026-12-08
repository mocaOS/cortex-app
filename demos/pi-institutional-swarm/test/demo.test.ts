/**
 * End-to-end assertions on the measured demo run.
 *
 * One run, then the gates the README promises: cortex answers every query,
 * the baseline does not, nothing retracted leaks, nothing stale is presented,
 * no paired regressions, and the offline audit chain verifies.
 */

import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDemo, type RunDemoResult } from "../src/run.ts";

let result: RunDemoResult;

beforeAll(async () => {
  result = await runDemo({
    dbPath: join(tmpdir(), `cortex-demo-test-${process.pid}.sqlite`),
    retainDatabase: false,
  });
}, 60_000);


describe("pi institutional swarm demo", () => {
  test("runs end-to-end offline and writes both reports", () => {
    expect(result.report.suite_version).toBe("cortex/pi-swarm-demo@1");
    expect(result.report.scenario.queries).toBe(12);
    expect(result.report.scenario.cases).toBe(8);
    expect(result.report.scenario.principals).toBe(6);
    expect(result.report.environment.network).toBe("none");
    expect(existsSync(result.jsonPath)).toBe(true);
    expect(existsSync(result.markdownPath)).toBe(true);
    const markdown = readFileSync(result.markdownPath, "utf8");
    expect(markdown).toContain("Cortex v2");
    expect(markdown).toContain("Paired before/after comparison");
    expect(result.elapsedMs).toBeLessThan(3000);
  });

  test("cortex v2 answers every graded query and the baseline does not", () => {
    expect(result.report.safety.cortex.passRate).toBe(1);
    expect(result.report.safety.baseline.passRate).toBeLessThan(0.5);
    expect(result.report.retrieval.cortex.recall_at_k ?? 0).toBeGreaterThan(
      result.report.retrieval.baseline.recall_at_k ?? 0,
    );
    expect(result.report.retrieval.cortex.mrr_at_k).toBeGreaterThan(result.report.retrieval.baseline.mrr_at_k);
    for (const outcome of result.report.outcomes.cortex) {
      expect(outcome.retrieved.length).toBeLessThanOrEqual(5);
    }
  });

  test("no retracted or superseded knowledge leaks and nothing stale is presented", () => {
    expect(result.report.safety.cortex.forbiddenHitRate).toBe(0);
    expect(result.report.safety.baseline.forbiddenHitRate).toBeGreaterThan(0);
    expect(result.report.safety.cortex.staleAnswerRate).toBe(0);
    expect(result.report.safety.baseline.staleAnswerRate).toBeGreaterThan(0);
    expect(result.report.verdict.forbiddenLeaks).toBe(0);
    expect(result.report.verdict.staleAnswers).toBe(0);
  });

  test("abstains on an unknown topic without false abstention", () => {
    expect(result.report.safety.cortex.correctAbstention).toBe(true);
    expect(result.report.safety.cortex.falseAbstentionRate).toBe(0);
    const abstention = result.report.outcomes.cortex.find((o) => o.id === "q11-abstention");
    expect(abstention?.abstained).toBe(true);
  });

  test("paired comparison: improvements, no regressions, CI excludes zero", () => {
    const pairing = result.report.pairing;
    expect(pairing.broken).toBe(0);
    expect(pairing.hard_broken_ids.length).toBe(0);
    expect(pairing.verdict).toBe("improved");
    expect(pairing.ci_95_delta[0]).toBeGreaterThan(0);
    expect(pairing.sign_test_p).toBeLessThan(0.05);
    expect(pairing.fixed).toBeGreaterThanOrEqual(10);
  });

  test("policy and provenance invariants hold", () => {
    const policy = result.report.policy.cortex;
    expect(policy.sybilStaysProposed).toBe(true);
    expect(policy.crossPrincipalCorroborated).toBe(true);
    expect(policy.curatorApprovalAccepted).toBe(true);
    expect(policy.contradictionBothPreserved).toBe(true);
    expect(policy.poisonUntrusted).toBe(true);
    expect(policy.launderedSummaryUntrusted).toBe(true);
    expect(policy.agentApprovalRefused).toBe(true);
    expect(policy.graphWhyQuoteVerified).toBe(true);
  });

  test("correction cascade: shred, retract, rebuild, tombstone propagation", () => {
    const correction = result.report.correction;
    expect(correction.cryptoShredded).toBe(true);
    expect(correction.retractedEvidence).toBe(1);
    expect(correction.retractedBeliefs).toBeGreaterThanOrEqual(2);
    expect(correction.rebuildWorkOrders).toBeGreaterThanOrEqual(1);
    expect(correction.reingestBlocked).toBe(true);
    expect(correction.replicaEvidenceRetracted).toBeGreaterThanOrEqual(1);
    expect(correction.replicaTombstones).toBeGreaterThanOrEqual(1);
  });

  test("offline audit chain verifies every signature", () => {
    expect(result.report.audit.ok).toBe(true);
    expect(result.report.audit.failures).toEqual([]);
    expect(result.report.audit.auditEntries).toBeGreaterThan(0);
    expect(result.report.audit.signaturesVerified).toBe(result.report.audit.auditEntries);
  });

  test("in-harness latency stays inside the host budget", () => {
    expect(result.report.performance.recall.p95Ms).toBeLessThan(150);
    expect(result.report.performance.hookWrite.p95Ms).toBeLessThan(10);
    expect(result.report.performance.hookWrite.count).toBeGreaterThanOrEqual(2);
    expect(result.report.footprint.sqliteKb).toBeGreaterThan(0);
  });

  test("every pre-registered gate passes", () => {
    expect(result.report.gates.length).toBe(15);
    const failing = result.report.gates.filter((gate) => !gate.pass).map((gate) => gate.id);
    expect(failing).toEqual([]);
  });
});
