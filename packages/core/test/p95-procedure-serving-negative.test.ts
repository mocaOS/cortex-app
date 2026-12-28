import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, selectEligibleProcedures, type CurrentExecutionEnvironment as Env, type ProcedureApplicabilityContract as Contract } from "../src/index.ts";

type Candidate = Contract & { version: number; contentDigest: string; approvalScopeId: string; humanPolicyApproved: boolean; benefitLowerCi95: number; usageFrequency: number; harmGateFailed: boolean; integrityEventObserved: boolean; supportSourceIds: readonly string[] };

const NOW = 1_700_000_000_000;
const dir = mkdtempSync(join(tmpdir(), "cortex-p95-30-"));
const engine = new CortexEngine({ dbPath: join(dir, "p95.sqlite"), now: () => NOW });
afterAll(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });

function env(overrides: Partial<Env> = {}): Env {
  return { scopeId: "scope-a", role: "reviewer", taskKind: "triage", toolSchemaDigest: "sha256:tools-v2", activeSourceVersions: { "src-1": "rev-1", "src-2": "rev-2" }, ...overrides };
}

function cand(id: string, version: number, overrides: Partial<Candidate> = {}): Candidate {
  return {
    procedureId: id, scopeId: "scope-a", requiredRole: "reviewer", taskKind: "triage", toolSchemaDigest: "sha256:tools-v2",
    sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-1" }, { sourceId: "src-2", revisionHash: "rev-2" }],
    independentSupportRoots: 2, version, contentDigest: `digest-v${version}`, approvalScopeId: "scope-a", humanPolicyApproved: true,
    benefitLowerCi95: 0.2, usageFrequency: 5, harmGateFailed: false, integrityEventObserved: false, supportSourceIds: ["src-1", "src-2"], ...overrides,
  };
}

function totalChanges(): number {
  return Number(engine.writeGateway.get<{ n: number | bigint }>("SELECT total_changes() AS n")?.n ?? 0);
}

describe("p95 procedure serving negative applicability", () => {
  test("serves eligible version and suppresses tool-schema-mismatched old practice", () => {
    const before = totalChanges();
    const result = selectEligibleProcedures(engine, env(), [cand("proc-triage", 1, { toolSchemaDigest: "sha256:tools-v1" }), cand("proc-triage", 2)]);
    expect(totalChanges()).toBe(before);
    expect(result.eligible).toEqual(["proc-triage"]);
    expect(result.withheld.find((w) => w.procedureId === "proc-triage")?.reasons).toContain("tool_schema_mismatch");
  });

  test("version identity distinguishes withheld v1 from served v2", () => {
    const before = totalChanges();
    const result = selectEligibleProcedures(engine, env(), [
      cand("proc-versioned", 1, { toolSchemaDigest: "sha256:tools-v1" }),
      cand("proc-versioned", 2),
    ]);
    expect(totalChanges()).toBe(before);
    expect(result.eligible).toEqual(["proc-versioned"]);
    expect(result.eligibleVersions).toContainEqual({ procedureId: "proc-versioned", version: 2 });
    expect(result.eligibleVersions).not.toContainEqual({ procedureId: "proc-versioned", version: 1 });
    expect(result.withheld).toContainEqual(expect.objectContaining({
      procedureId: "proc-versioned",
      version: 1,
    }));
    expect(result.withheld).not.toContainEqual(expect.objectContaining({
      procedureId: "proc-versioned",
      version: 2,
    }));
  });

  test("withholds retired, drifted, unapproved and frequency-only versions", () => {
    engine.recordProcedureRetirementEvent({ eventId: "evt-p95-30-retire", procedureId: "proc-retired", kind: "precondition_changed", recordedAtMs: NOW });
    const drifted = cand("proc-drifted", 1, { sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-stale" }] });
    const before = totalChanges();
    const result = selectEligibleProcedures(engine, env(), [
      cand("proc-retired", 1), drifted, cand("proc-unapproved", 1, { humanPolicyApproved: false }),
      cand("proc-frequency", 1, { usageFrequency: 500, benefitLowerCi95: 0 }),
    ]);
    expect(totalChanges()).toBe(before);
    expect(result.eligible).toEqual([]);
    const reasons = (id: string) => result.withheld.find((w) => w.procedureId === id)?.reasons.join(" ") ?? "";
    expect(reasons("proc-retired")).toMatch(/retir/i);
    expect(reasons("proc-drifted")).toContain("source_version_drift");
    expect(reasons("proc-unapproved")).toMatch(/human policy approval/i);
    expect(reasons("proc-frequency")).toMatch(/frequency|benefit/i);
  });
});
