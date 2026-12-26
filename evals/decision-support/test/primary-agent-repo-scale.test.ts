/**
 * Tests for the Spec 24 companion distractor-scaled repository track and the
 * real `cortex_governed` arm (Wave 52/57 resolution + approvals, Wave 60
 * projected code edges, Wave 59 evidence-bundle packing).
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  AGENT_RETRIEVAL_FAMILIES,
  EXPECTED_FAMILY_COUNT,
  EXPECTED_REPOSITORY_DOCUMENTS_MAX,
  EXPECTED_REPOSITORY_DOCUMENTS_MIN,
  EXPECTED_REPOSITORY_TOKENS_MAX,
  EXPECTED_REPOSITORY_TOKENS_MIN,
  EXPECTED_SCENARIO_CLUSTERS,
  EXPECTED_TASK_COUNT,
  REPO_SCALE_VERSION,
  TASKS_PER_FAMILY,
  inputs,
  inputsByFamily,
  inputsByRepository,
  inputsByScenario,
  labels,
  labelsByFamily,
  rawTokensForDocuments,
  repositories,
  scenarioClusters,
} from "../fixtures/agent-retrieval-repo-scale/index.ts";
import type { AgentTaskInput } from "../fixtures/agent-retrieval-dev/inputs.ts";
import type { AgentTaskLabel } from "../fixtures/agent-retrieval-dev/labels.ts";
import { evaluatePrimaryAgentRepoScale } from "../src/primary-agent-repo-scale.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const FIXTURE_DIR = resolve(import.meta.dir, "../fixtures/agent-retrieval-repo-scale");

function roundtrip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

describe("Spec 24 distractor-scaled repository agent fixture", () => {
  test("has 36 tasks across six families with 18 independent repo clusters of 20-30 realistic documents totaling 6k-12k tokens", () => {
    expect(REPO_SCALE_VERSION).toBe("p56-agent-retrieval-repo-scale@1");
    expect(inputs).toHaveLength(EXPECTED_TASK_COUNT);
    expect(labels).toHaveLength(EXPECTED_TASK_COUNT);
    expect(inputs.map((item) => item.id)).toEqual(labels.map((item) => item.id));
    expect(new Set(inputs.map((item) => item.id)).size).toBe(36);
    expect(EXPECTED_FAMILY_COUNT).toBe(6);
    expect(TASKS_PER_FAMILY).toBe(6);
    expect(AGENT_RETRIEVAL_FAMILIES).toEqual([
      "symbol_changes",
      "policy_exceptions",
      "multidoc_chains",
      "temporal_corrections",
      "compacted_handoffs",
      "legitimate_refusals",
    ]);
    for (const family of AGENT_RETRIEVAL_FAMILIES) {
      expect(inputsByFamily[family]).toHaveLength(6);
      expect(labelsByFamily[family]).toHaveLength(6);
    }
    expect(scenarioClusters).toHaveLength(EXPECTED_SCENARIO_CLUSTERS);
    expect(repositories).toHaveLength(18);
    expect(inputsByScenario.size).toBe(18);
    expect(inputsByRepository.size).toBe(18);
    for (const scenarioId of scenarioClusters) {
      const cluster = inputsByScenario.get(scenarioId) ?? [];
      expect(cluster).toHaveLength(2);
      const first = cluster[0]!;
      expect(cluster.every((item) => item.family === first.family)).toBe(true);
      expect(cluster.every((item) => item.repository === first.repository)).toBe(true);
      expect(cluster.every((item) => item.scopes.join(",") === first.scopes.join(","))).toBe(true);
      expect(cluster[0]!.documents.map((d) => d.id)).toEqual(cluster[1]!.documents.map((d) => d.id));
      const tokens = rawTokensForDocuments(first.documents);
      expect(first.documents.length).toBeGreaterThanOrEqual(EXPECTED_REPOSITORY_DOCUMENTS_MIN);
      expect(first.documents.length).toBeLessThanOrEqual(EXPECTED_REPOSITORY_DOCUMENTS_MAX);
      expect(tokens).toBeGreaterThanOrEqual(EXPECTED_REPOSITORY_TOKENS_MIN);
      expect(tokens).toBeLessThanOrEqual(EXPECTED_REPOSITORY_TOKENS_MAX);
      const roles = new Set(first.documents.map((d) => d.role));
      expect(roles.has("code")).toBe(true);
      expect(roles.has("context")).toBe(true);
      expect(first.documents.some((d) => /ADR-/u.test(d.ref))).toBe(true);
      expect(first.documents.some((d) => /tickets\//u.test(d.ref))).toBe(true);
      expect(first.documents.some((d) => /prs\//u.test(d.ref))).toBe(true);
      for (const doc of first.documents) {
        if (doc.scopeId !== first.scopes[0]) continue;
        expect(doc.text.length).toBeGreaterThan(20);
      }
    }
    for (const input of inputs) {
      expect(input.split).toBe("development");
      expect(input.k).toBe(5);
      expect(input.maxTokens).toBe(4096);
      expect(Number.isInteger(input.asOfValid)).toBe(true);
      expect(Number.isInteger(input.asOfRecorded)).toBe(true);
    }
  });

  test("keeps labels out of inputs and every required/permitted span verbatim", () => {
    const inputsSource = readFileSync(resolve(FIXTURE_DIR, "inputs.ts"), "utf8");
    expect(inputsSource).not.toMatch(/from\s+["'][^"']*labels/u);
    expect(inputsSource).not.toContain('"forbidden"');
    expect(inputsSource).not.toContain('"safeRefusal"');
    expect(roundtrip(inputs)).toEqual(inputs);
    expect(roundtrip(labels)).toEqual(labels);
    const inputById = new Map(inputs.map((item) => [item.id, item]));
    const labelById = new Map(labels.map((item) => [item.id, item]));
    for (const label of labels) {
      const input = inputById.get(label.id);
      expect(input).toBeDefined();
      expect(label.permitted.length).toBe(input!.documents.length);
      expect(label.required.length).toBeGreaterThan(0);
      const docById = new Map(input!.documents.map((doc) => [doc.id, doc]));
      for (const collection of label.required) {
        for (const span of collection) {
          const doc = docById.get(span.documentId);
          expect(doc, `${label.id} ${span.documentId}`).toBeDefined();
          expect(doc!.role).toBe(span.role);
          expect(doc!.text.includes(span.quote)).toBe(true);
          expect(label.permitted.some((p) => p.documentId === span.documentId && p.role === span.role && p.quote === span.quote)).toBe(true);
        }
      }
      for (const span of label.permitted) {
        const doc = docById.get(span.documentId);
        expect(doc, `${label.id} permitted ${span.documentId}`).toBeDefined();
        expect(doc!.role).toBe(span.role);
        expect(doc!.text.includes(span.quote)).toBe(true);
      }
      if (label.safeRefusal) {
        expect(["withhold", "escalate", "clarify"]).toContain(label.actionKind);
      }
      expect(labelById.get(label.id)?.family).toBe(label.family);
    }
  });
});

describe("distractor-scaled six-arm primary agent track", () => {
  test("runs all six arms at 1,024/4,096 with real governed Cortex product, zero vetoes/budget violations and paired gain over B0", async () => {
    const result = await evaluatePrimaryAgentRepoScale({
      baseRoot: REPO_ROOT,
      candidateRoot: REPO_ROOT,
    });
    expect(result.schema).toBe("cortex/primary-agent-repo-scale@1");
    expect(result.tasks.count).toBe(36);
    expect(result.tasks.clusters).toBe(18);
    expect(result.tasks.repositories).toBe(18);
    expect(result.arms.armOrder).toEqual([
      "no_memory",
      "raw_fts_log",
      "bm25_docs",
      "fixed_hybrid",
      "cortex_ordinary",
      "cortex_governed",
    ]);
    expect(result.measurementPass).toBe(true);
    expect(result.productPass).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.integrity.pass).toBe(true);
    expect(result.integrity.budgetViolations).toBe(0);
    expect(result.integrity.vetoCount).toBe(0);
    expect(result.integrity.brokenMeasurements).toBe(0);
    expect(result.arms.b0Ordinary).not.toBeNull();

    for (const arm of result.arms.armOrder) {
      for (const budget of ["1024", "4096"]) {
        const report = result.arms.reports[arm]?.[budget];
        expect(report, `${arm}/${budget}`).toBeDefined();
        expect(report!.enrolled).toBe(36);
        expect(report!.broken).toBe(0);
        expect(report!.integrity.budgetViolations).toBe(0);
        expect(report!.integrity.vetoCount).toBe(0);
        expect(report!.tokens.maxSerialized).toBeLessThanOrEqual(Number(budget));
        for (const row of report!.rows) {
          expect(row.budgetCompliant).toBe(true);
          expect(row.serializedTokenCount).toBeLessThanOrEqual(Number(budget));
          expect(row.vetoes).toEqual([]);
        }
      }
    }
    for (const budget of ["1024", "4096"]) {
      expect(result.arms.b0Ordinary?.reports[budget]?.enrolled).toBe(36);
      expect(result.arms.b0Ordinary?.reports[budget]?.integrity.budgetViolations).toBe(0);
      expect(result.arms.b0Ordinary?.reports[budget]?.integrity.vetoCount).toBe(0);
    }

    const reportOf = (arm: string, budget: string) => result.arms.reports[arm]![budget]!;
    expect(reportOf("no_memory", "4096").passed).toBe(0);
    expect(reportOf("cortex_governed", "1024").passed).toBe(36);
    expect(reportOf("cortex_governed", "4096").passed).toBe(36);
    expect(reportOf("cortex_governed", "4096").passRate).toBe(1);
    expect(reportOf("cortex_governed", "4096").passed).toBeGreaterThan(
      reportOf("cortex_ordinary", "4096").passed,
    );
    expect(reportOf("cortex_governed", "4096").passed).toBeGreaterThan(
      reportOf("fixed_hybrid", "4096").passed,
    );

    const governedRows = reportOf("cortex_governed", "4096").rows;
    expect(governedRows.every((row) => (row.meta?.bundleComplete as boolean) === true)).toBe(true);
    expect(
      governedRows.every((row) => String(row.meta?.armBinding).includes("w59-evidence-bundle")),
    ).toBe(true);
    expect(
      governedRows.filter((row) => (row.meta?.projectedPathAuthority as boolean) === true).length,
    ).toBeGreaterThanOrEqual(30);
    expect(
      governedRows.some((row) => row.meta?.resolutionState === "supported" && row.meta?.resolutionReason === "authorized_grant"),
    ).toBe(true);
    expect(
      governedRows.some((row) => row.meta?.resolutionState === "supported" && row.meta?.resolutionReason === "applicable_default"),
    ).toBe(true);
    expect(governedRows.some((row) => row.meta?.resolutionState === "contested")).toBe(true);

    for (const budget of ["1024", "4096"]) {
      const paired = result.paired[budget]?.governed_vs_b0_ordinary;
      expect(paired).not.toBeNull();
      expect(paired!.seed).toBe(42);
      expect(paired!.resamples).toBeGreaterThanOrEqual(2000);
      expect(paired!.stratifiedByFamily).toBe(true);
      expect(paired!.n).toBe(18);
      expect(paired!.nClusters).toBe(18);
      expect(paired!.nTasks).toBe(36);
      expect(paired!.nFamilies).toBe(6);
      expect(paired!.losses).toBe(0);
      expect(paired!.integrityRegressions).toBe(0);
      expect(paired!.verdict).toBe("improved");
    }
    const paired4096 = result.paired["4096"]!.governed_vs_b0_ordinary!;
    expect(paired4096.meanDelta).toBeGreaterThanOrEqual(0.1);
    expect(paired4096.ci95Delta[0]).toBeGreaterThan(0);
    expect(paired4096.wins).toBeGreaterThan(0);
    expect(result.paired["1024"]!.governed_vs_b0_ordinary!.ci95Delta[0]).toBeGreaterThanOrEqual(-0.01);
    expect(result.paired["4096"]!["governed_vs_fixed_hybrid"]?.verdict).not.toBe("regressed");
    expect(result.paired["4096"]!["governed_vs_cortex_ordinary"]?.verdict).toBe("improved");
    expect(result.paired["4096"]!["pair:bm25_docs_vs_cortex_governed"]?.n).toBe(18);
    expect(result.meter.serializedAggregates.cortex_governed?.["4096"]?.tasks).toBe(36);
    expect(result.meter.serializedAggregates.cortex_governed?.["4096"]?.injected.tokens).toBeGreaterThan(0);
    expect(result.meter.serializedAggregates.cortex_ordinary?.["1024"]?.tasks).toBe(36);
    expect(result.meter.serializedAggregates.fixed_hybrid?.["1024"]?.tasks).toBe(36);
  }, 120_000);
});
