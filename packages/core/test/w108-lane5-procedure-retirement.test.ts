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
  type ProcedureServingCandidate,
} from "../src/index.ts";

const NOW = 1_810_000_000_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-w108-l5-"));
  dirs.push(dir);
  return join(dir, "cortex.sqlite");
}

const ENV: CurrentExecutionEnvironment = {
  scopeId: "scope:l5",
  role: "operator",
  taskKind: "billing",
  toolSchemaDigest: "sha256:schema-v1",
  activeSourceVersions: { "src:invoice": "rev-1" },
};

function candidate(
  procedureId: string,
  version: number,
  overrides: Partial<ProcedureServingCandidate> = {},
): ProcedureServingCandidate {
  return {
    procedureId,
    scopeId: "scope:l5",
    requiredRole: "operator",
    taskKind: "billing",
    toolSchemaDigest: "sha256:schema-v1",
    sourceVersions: [{ sourceId: "src:invoice", revisionHash: "rev-1" }],
    independentSupportRoots: 2,
    version,
    contentDigest: `sha256:content-v${version}`,
    approvalScopeId: "scope:l5",
    humanPolicyApproved: true,
    benefitLowerCi95: 0.2,
    usageFrequency: 5,
    harmGateFailed: false,
    integrityEventObserved: false,
    supportSourceIds: ["src:invoice"],
    ...overrides,
  };
}

function setup(engine: CortexEngine) {
  const signer = generateKeypair("human:l5", "human");
  engine.registerPrincipal(signer);
  const scope = engine.createScope(
    { id: "scope:l5", name: "l5", kind: "team" },
    signer,
  );
  engine.grantContinuity(scope.id, signer.principalId);
  return { signer, scopeId: scope.id };
}

function approve(
  engine: CortexEngine,
  signer: ReturnType<typeof generateKeypair>,
  procedureId: string,
  version: number,
  overrides: Partial<Parameters<CortexEngine["recordProcedureVersionApproval"]>[0]> = {},
) {
  return engine.recordProcedureVersionApproval(
    {
      scopeId: "scope:l5",
      procedureId,
      version,
      toolSchemaDigest: "sha256:schema-v1",
      requiredRole: "operator",
      taskKind: "billing",
      sourceVersions: [{ sourceId: "src:invoice", revisionHash: "rev-1" }],
      contentDigest: `sha256:content-v${version}`,
      supportSourceIds: ["src:invoice"],
      ...overrides,
    },
    signer,
  );
}

function trial(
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
      scopeId: "scope:l5",
      procedureId,
      version,
      toolSchemaDigest: "sha256:schema-v1",
      scenarioId: `scenario:${procedureId}:v${version}:${index}`,
      independentRootId: `root:${procedureId}:v${version}:${index}`,
      expectedEffect: "resolve billing dispute",
      observedEffect: "success",
      consentGranted: true,
      supportSourceIds: ["src:invoice"],
      sourceVersions: [{ sourceId: "src:invoice", revisionHash: "rev-1" }],
      ...overrides,
    },
    signer,
  );
  expect(result.accepted).toBe(true);
  return result;
}

const totalChanges = (engine: CortexEngine): number =>
  Number(
    engine.writeGateway.get<{ n: number | bigint }>(
      "SELECT total_changes() AS n",
    )?.n ?? 0,
  );

describe("Wave 108 lane 5 version-bound procedure harm retirement", () => {
  test("harm on (procedure, v1) retires atomically across reopen; v2 stays fresh", () => {
    const dbPath = freshDb();
    const first = new CortexEngine({ dbPath, now: () => NOW });
    let signer!: ReturnType<typeof generateKeypair>;
    try {
      const setupResult = setup(first);
      signer = setupResult.signer;
      for (const index of [0, 1]) {
        trial(first, signer, "proc:harm", 1, index);
      }
      const harm = trial(first, signer, "proc:harm", 1, 2, {
        observedEffect: "harm",
      });
      expect(harm.accepted).toBe(true);
      expect(
        first
          .writeGateway
          .all<{ event_id: string }>(
            "SELECT event_id FROM p81_procedure_retirements WHERE procedure_id = ?",
            ["proc:harm"],
          )
          .map((row) => row.event_id),
      ).toEqual([expect.stringContaining(":v1:harm")]);
      expect(first.listProcedureRetirementEvents("proc:harm", 1)).toHaveLength(1);
    } finally {
      first.close();
    }

    const reopened = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const persistenceV1 = reopened.getProcedureRestartPersistence("proc:harm", 1);
      expect(persistenceV1.activeAfterRestart).toBe(false);
      expect(persistenceV1.staleResurrectionBlocked).toBe(true);
      const persistenceV2 = reopened.getProcedureRestartPersistence("proc:harm", 2);
      expect(persistenceV2.activeAfterRestart).toBe(true);
      expect(persistenceV2.reason).toBe("no_retirement_trigger_observed");

      // Approve both versions and give v2 its own two independent positive trials.
      approve(reopened, signer, "proc:harm", 1);
      approve(reopened, signer, "proc:harm", 2);
      trial(reopened, signer, "proc:harm", 2, 0);
      trial(reopened, signer, "proc:harm", 2, 1);

      const before = totalChanges(reopened);
      const decision = selectEligibleProcedures(reopened, ENV, [
        candidate("proc:harm", 1),
        candidate("proc:harm", 2),
      ]);
      expect(decision.eligibleVersions).toContainEqual({
        procedureId: "proc:harm",
        version: 2,
      });
      expect(decision.eligibleVersions).not.toContainEqual({
        procedureId: "proc:harm",
        version: 1,
      });
      const withheldV1 = decision.withheld.find(
        (item) => item.procedureId === "proc:harm" && item.version === 1,
      );
      expect(withheldV1?.reasons.join(" ")).toMatch(
        /harm|retir|persist|restart|outcome/i,
      );
      expect(totalChanges(reopened)).toBe(before);
    } finally {
      reopened.close();
    }
  });

  test("persisted approval, roots, tool contract and benefit are derived per exact version with zero writes", () => {
    const dbPath = freshDb();
    const first = new CortexEngine({ dbPath, now: () => NOW });
    let signer!: ReturnType<typeof generateKeypair>;
    try {
      const setupResult = setup(first);
      signer = setupResult.signer;
      approve(first, signer, "proc:approved", 2, {
        contentDigest: "sha256:content-v2",
      });
      trial(first, signer, "proc:approved", 2, 0);
      trial(first, signer, "proc:approved", 2, 1);
      // v1 has its own persisted approval + trials but is not what v2 inherits.
      approve(first, signer, "proc:approved", 1, {
        contentDigest: "sha256:content-v1",
      });
      trial(first, signer, "proc:approved", 1, 0);
      trial(first, signer, "proc:approved", 1, 1);
      expect(first.getProcedureVersionApproval("scope:l5", "proc:approved", 2)?.approvedBy).toBe(
        signer.principalId,
      );
      expect(first.listProcedureVersionApprovals("proc:approved", "scope:l5")).toHaveLength(2);
      expect(() =>
        approve(first, signer, "proc:approved", 2, {
          contentDigest: "sha256:conflicting-content",
        }),
      ).toThrow();
    } finally {
      first.close();
    }

    const reopened = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const before = totalChanges(reopened);
      // Candidate-only claims without persisted approval/outcomes are withheld.
      const forged = selectEligibleProcedures(reopened, ENV, [
        candidate("proc:forged", 1, {
          humanPolicyApproved: true,
          independentSupportRoots: 10,
          benefitLowerCi95: 0.9,
        }),
      ]);
      expect(forged.eligible).toEqual([]);
      expect(forged.withheld[0]?.reasons.join(" ")).toMatch(/approval|outcome/i);

      // Exact persisted version is eligible (v2 has approval + 2 roots).
      const approvedResult = selectEligibleProcedures(reopened, ENV, [
        candidate("proc:approved", 2),
      ]);
      expect(approvedResult.eligible).toEqual(["proc:approved"]);
      expect(approvedResult.eligibleVersions).toEqual([
        { procedureId: "proc:approved", version: 2 },
      ]);
      // Changed tool contract in env suppresses old version.
      const changedEnv = selectEligibleProcedures(
        reopened,
        { ...ENV, toolSchemaDigest: "sha256:schema-v2" },
        [candidate("proc:approved", 2)],
      );
      expect(changedEnv.eligible).toEqual([]);
      expect(changedEnv.withheld[0]?.reasons.join(" ")).toMatch(
        /tool[_ ]?schema|tool_contract/i,
      );
      expect(totalChanges(reopened)).toBe(before);
    } finally {
      reopened.close();
    }
  });
});
