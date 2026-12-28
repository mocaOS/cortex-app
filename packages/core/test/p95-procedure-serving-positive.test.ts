import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, selectEligibleProcedures, type CurrentExecutionEnvironment } from "../src/index.ts";
type Candidate = Parameters<typeof selectEligibleProcedures>[2][number];
type Selection = ReturnType<typeof selectEligibleProcedures>;
const NOW = 1_700_000_000_000; const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const openEngine = (): CortexEngine => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p95-serving-")); dirs.push(dir);
  return new CortexEngine({ dbPath: join(dir, "serving.sqlite"), now: () => NOW });
};
const totalChanges = (engine: CortexEngine): number =>
  Number(engine.writeGateway.get<{ n: number | bigint }>("SELECT total_changes() AS n")?.n ?? 0);

const ENV: CurrentExecutionEnvironment = {
  scopeId: "scope:a", role: "operator", taskKind: "billing", toolSchemaDigest: "schema:v2",
  activeSourceVersions: { "src-1": "rev-2" },
};
const BASE: Omit<Candidate, "procedureId"> = {
  scopeId: "scope:a", requiredRole: "operator", taskKind: "billing", toolSchemaDigest: "schema:v2",
  sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-2" }], independentSupportRoots: 3,
  version: 2, contentDigest: "digest:v2", approvalScopeId: "scope:a", humanPolicyApproved: true,
  benefitLowerCi95: 0.12, usageFrequency: 12, harmGateFailed: false, integrityEventObserved: false, supportSourceIds: ["src-1"],
};
const candidate = (procedureId: string, overrides: Partial<Candidate> = {}): Candidate =>
  ({ ...BASE, procedureId, ...overrides });
function expectBlocked(sel: Selection, id: string, concept: RegExp): void {
  expect(sel.eligible).not.toContain(id);
  const entry = sel.withheld.find((item) => item.procedureId === id);
  expect(entry?.reasons.length ?? 0).toBeGreaterThan(0);
  expect((entry?.reasons ?? []).join(" | ")).toMatch(concept);
}
describe("p95 procedure serving positive controls", () => {
  test("serves eligible current version and withholds mismatched or gated versions with zero writes", () => {
    const engine = openEngine();
    try {
      const before = totalChanges(engine);
      const fresh = selectEligibleProcedures(engine, ENV, [
        candidate("proc:current"), candidate("proc:old-schema", { toolSchemaDigest: "schema:v1" }),
      ]);
      expect(fresh.eligible).toEqual(["proc:current"]);
      expect(fresh.withheld).toHaveLength(1);
      expectBlocked(fresh, "proc:old-schema", /tool[_ ]?schema/i);
      expect(totalChanges(engine)).toBe(before);
      expect(engine.recordProcedureRetirementEvent({
        eventId: "ret:1", procedureId: "proc:retired", kind: "harm", recordedAtMs: NOW,
      }).recorded).toBe(true);
      const afterRetire = totalChanges(engine);
      const blocked: Array<[Candidate, RegExp]> = [
        [candidate("proc:retired"), /retir|restart|persist/i],
        [candidate("proc:unapproved", { humanPolicyApproved: false }), /approval/i],
        [candidate("proc:cross-scope", { approvalScopeId: "scope:b" }), /scope/i],
        [candidate("proc:drifted", { sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-1" }] }), /drift/i],
        [candidate("proc:frequency", { usageFrequency: 500, benefitLowerCi95: 0 }), /frequency|benefit/i],
        [candidate("proc:one-root", { independentSupportRoots: 1 }), /root/i],
        [candidate("proc:harm", { harmGateFailed: true }), /harm/i],
        [candidate("proc:integrity", { integrityEventObserved: true }), /integrity/i],
      ];
      const result = selectEligibleProcedures(engine, ENV, [candidate("proc:current"), ...blocked.map(([c]) => c)]);
      expect(result.eligible).toEqual(["proc:current"]);
      expect(result.withheld.map((w) => w.procedureId).sort()).toEqual(blocked.map(([c]) => c.procedureId).sort());
      for (const [item, concept] of blocked) expectBlocked(result, item.procedureId, concept);
      expect(totalChanges(engine)).toBe(afterRetire);
    } finally { engine.close(); }
  });
});
