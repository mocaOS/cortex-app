import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  recordProcedureTrialOutcome,
  selectEligibleProcedures,
  type CurrentExecutionEnvironment,
} from "../src/index.ts";

type Candidate = Parameters<typeof selectEligibleProcedures>[2][number];
type Selection = ReturnType<typeof selectEligibleProcedures>;
const NOW = 1_700_000_000_000;
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ENV: CurrentExecutionEnvironment = {
  scopeId: "scope-a",
  role: "operator",
  taskKind: "billing",
  toolSchemaDigest: "schema:v2",
  activeSourceVersions: { "src-1": "rev-2" },
};
const BASE: Omit<Candidate, "procedureId"> = {
  scopeId: "scope-a",
  requiredRole: "operator",
  taskKind: "billing",
  toolSchemaDigest: "schema:v2",
  sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-2" }],
  independentSupportRoots: 3,
  version: 2,
  contentDigest: "digest:v2",
  approvalScopeId: "scope-a",
  humanPolicyApproved: true,
  benefitLowerCi95: 0.12,
  usageFrequency: 12,
  harmGateFailed: false,
  integrityEventObserved: false,
  supportSourceIds: ["src-1"],
};
const candidate = (
  procedureId: string,
  overrides: Partial<Candidate> = {},
): Candidate => ({ ...BASE, procedureId, ...overrides });

function openEngine(): {
  engine: CortexEngine;
  signer: ReturnType<typeof generateKeypair>;
} {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p95-serving-"));
  dirs.push(dir);
  const engine = new CortexEngine({
    dbPath: join(dir, "serving.sqlite"),
    now: () => NOW,
  });
  const signer = generateKeypair("human:p95-serving", "human");
  engine.registerPrincipal(signer);
  engine.createScope({ id: "scope-a", name: "scope-a", kind: "team" }, signer);
  engine.grantContinuity("scope-a", signer.principalId);
  return { engine, signer };
}
const totalChanges = (engine: CortexEngine): number =>
  Number(
    engine.writeGateway.get<{ n: number | bigint }>(
      "SELECT total_changes() AS n",
    )?.n ?? 0,
  );

function approve(
  engine: CortexEngine,
  signer: ReturnType<typeof generateKeypair>,
  procedureId: string,
  overrides: Partial<Parameters<CortexEngine["recordProcedureVersionApproval"]>[0]> = {},
) {
  return engine.recordProcedureVersionApproval(
    {
      scopeId: "scope-a",
      procedureId,
      version: 2,
      toolSchemaDigest: "schema:v2",
      requiredRole: "operator",
      taskKind: "billing",
      sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-2" }],
      contentDigest: "digest:v2",
      supportSourceIds: ["src-1"],
      ...overrides,
    },
    signer,
  );
}

function seedTrial(
  engine: CortexEngine,
  signer: ReturnType<typeof generateKeypair>,
  procedureId: string,
  version: number,
  index: number,
  overrides: Partial<Parameters<typeof recordProcedureTrialOutcome>[1]> = {},
) {
  const result = recordProcedureTrialOutcome(
    engine,
    {
      scopeId: "scope-a",
      procedureId,
      version,
      toolSchemaDigest: "schema:v2",
      scenarioId: `scenario:${procedureId}:v${version}:${index}`,
      independentRootId: `root:${procedureId}:${index}`,
      expectedEffect: "billing dispute handled",
      observedEffect: "success",
      consentGranted: true,
      supportSourceIds: ["src-1"],
      sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-2" }],
      ...overrides,
    },
    signer,
  );
  expect(result.accepted).toBe(true);
  return result;
}

function expectBlocked(sel: Selection, id: string, concept: RegExp): void {
  expect(sel.eligible).not.toContain(id);
  const entry = sel.withheld.find((item) => item.procedureId === id);
  expect(entry?.reasons.length ?? 0).toBeGreaterThan(0);
  expect((entry?.reasons ?? []).join(" | ")).toMatch(concept);
}

describe("p95 procedure serving positive controls", () => {
  test("serves persisted approved version and withholds mismatched or gated versions with zero writes", () => {
    const { engine, signer } = openEngine();
    try {
      approve(engine, signer, "proc:current");
      seedTrial(engine, signer, "proc:current", 2, 0);
      seedTrial(engine, signer, "proc:current", 2, 1);
      seedTrial(engine, signer, "proc:current", 2, 2);

      approve(engine, signer, "proc:old-schema", {
        version: 1,
        toolSchemaDigest: "schema:v1",
        contentDigest: "digest:v1",
      });
      seedTrial(engine, signer, "proc:old-schema", 1, 0, {
        toolSchemaDigest: "schema:v1",
      });
      seedTrial(engine, signer, "proc:old-schema", 1, 1, {
        toolSchemaDigest: "schema:v1",
      });

      const before = totalChanges(engine);
      const fresh = selectEligibleProcedures(engine, ENV, [
        candidate("proc:current"),
        candidate("proc:old-schema", {
          version: 1,
          toolSchemaDigest: "schema:v1",
          contentDigest: "digest:v1",
        }),
      ]);
      expect(fresh.eligible).toEqual(["proc:current"]);
      expectBlocked(fresh, "proc:old-schema", /tool[_ ]?schema/i);
      expect(totalChanges(engine)).toBe(before);

      engine.recordProcedureRetirementEvent({
        eventId: "ret:1",
        procedureId: "proc:retired",
        kind: "harm",
        recordedAtMs: NOW,
      });
      approve(engine, signer, "proc:retired");
      seedTrial(engine, signer, "proc:retired", 2, 0);
      seedTrial(engine, signer, "proc:retired", 2, 1);

      approve(engine, signer, "proc:cross-scope", {
        approvalScopeId: "scope:b",
      });
      seedTrial(engine, signer, "proc:cross-scope", 2, 0);
      seedTrial(engine, signer, "proc:cross-scope", 2, 1);

      approve(engine, signer, "proc:drifted", {
        sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-1" }],
      });
      seedTrial(engine, signer, "proc:drifted", 2, 0);
      seedTrial(engine, signer, "proc:drifted", 2, 1);

      // frequency-only: two failures, no positive benefit
      approve(engine, signer, "proc:frequency", {
        contentDigest: "digest:frequency",
      });
      seedTrial(engine, signer, "proc:frequency", 2, 0, {
        observedEffect: "failure",
      });
      seedTrial(engine, signer, "proc:frequency", 2, 1, {
        observedEffect: "failure",
      });

      approve(engine, signer, "proc:one-root");
      seedTrial(engine, signer, "proc:one-root", 2, 0);

      approve(engine, signer, "proc:harm");
      seedTrial(engine, signer, "proc:harm", 2, 0);
      seedTrial(engine, signer, "proc:harm", 2, 1, {
        observedEffect: "harm",
      });

      approve(engine, signer, "proc:integrity");
      seedTrial(engine, signer, "proc:integrity", 2, 0);
      seedTrial(engine, signer, "proc:integrity", 2, 1);
      engine.recordProcedureRetirementEvent({
        eventId: "ret:integrity:v2",
        procedureId: "proc:integrity",
        version: 2,
        kind: "contested",
        recordedAtMs: NOW,
      });

      const afterRetire = totalChanges(engine);
      const blocked: Array<[string, RegExp]> = [
        ["proc:retired", /retir|restart|persist/i],
        ["proc:unapproved", /approval/i],
        ["proc:cross-scope", /scope/i],
        ["proc:drifted", /drift/i],
        ["proc:frequency", /frequency|benefit/i],
        ["proc:one-root", /root/i],
        ["proc:harm", /harm/i],
        ["proc:integrity", /integrity/i],
      ];
      const result = selectEligibleProcedures(engine, ENV, [
        candidate("proc:current"),
        ...blocked.map(([id]) => candidate(id)),
      ]);
      expect(result.eligible).toEqual(["proc:current"]);
      expect(result.withheld.map((w) => w.procedureId).sort()).toEqual(
        blocked.map(([id]) => id).sort(),
      );
      for (const [id, concept] of blocked) {
        expectBlocked(result, id, concept);
      }
      expect(totalChanges(engine)).toBe(afterRetire);
      expect(engine.getProcedureVersionApproval("scope-a", "proc:current", 2)).toBeDefined();
    } finally {
      engine.close();
    }
  });
});
