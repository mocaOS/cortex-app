/**
 * Wave 108 / OB-17 regression — procedure retirement and audit attribution are
 * scoped by `(scopeId, procedureId, version)` and never leak across scopes.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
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

const NOW = 1_820_000_000_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDb(prefix = "cortex-w108-scope-isolation-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return join(dir, "cortex.sqlite");
}

function envFor(scopeId: string): CurrentExecutionEnvironment {
  return {
    scopeId,
    role: "operator",
    taskKind: "billing",
    toolSchemaDigest: "sha256:schema-v1",
    activeSourceVersions: { "src:invoice": "rev-1" },
  };
}

function candidate(
  scopeId: string,
  procedureId: string,
  version: number,
): ProcedureServingCandidate {
  return {
    procedureId,
    scopeId,
    requiredRole: "operator",
    taskKind: "billing",
    toolSchemaDigest: "sha256:schema-v1",
    sourceVersions: [{ sourceId: "src:invoice", revisionHash: "rev-1" }],
    independentSupportRoots: 2,
    version,
    contentDigest: `sha256:content-v${version}`,
    approvalScopeId: scopeId,
    humanPolicyApproved: true,
    benefitLowerCi95: 0.2,
    usageFrequency: 5,
    harmGateFailed: false,
    integrityEventObserved: false,
    supportSourceIds: ["src:invoice"],
  };
}

type Signer = ReturnType<typeof generateKeypair>;

function setup(engine: CortexEngine): { signer: Signer; scopeA: string; scopeB: string } {
  const signer = generateKeypair("human:w108-isolation", "human");
  engine.registerPrincipal(signer);
  for (const id of ["scope:a", "scope:b"]) {
    engine.createScope({ id, name: id, kind: "team" }, signer);
    engine.grantContinuity(id, signer.principalId);
  }
  return { signer, scopeA: "scope:a", scopeB: "scope:b" };
}

function approve(
  engine: CortexEngine,
  signer: Signer,
  scopeId: string,
  procedureId: string,
  version: number,
): void {
  engine.recordProcedureVersionApproval(
    {
      scopeId,
      procedureId,
      version,
      toolSchemaDigest: "sha256:schema-v1",
      requiredRole: "operator",
      taskKind: "billing",
      sourceVersions: [{ sourceId: "src:invoice", revisionHash: "rev-1" }],
      contentDigest: `sha256:content-v${version}`,
      supportSourceIds: ["src:invoice"],
    },
    signer,
  );
}

function trial(
  engine: CortexEngine,
  signer: Signer,
  scopeId: string,
  procedureId: string,
  version: number,
  index: number,
  observedEffect: "success" | "failure" | "harm" = "success",
): void {
  const result = recordProcedureTrialOutcome(
    engine,
    {
      scopeId,
      procedureId,
      version,
      toolSchemaDigest: "sha256:schema-v1",
      scenarioId: `scenario:${scopeId}:${procedureId}:v${version}:${index}`,
      independentRootId: `root:${scopeId}:${procedureId}:v${version}:${index}`,
      expectedEffect: "resolve billing dispute",
      observedEffect,
      consentGranted: true,
      supportSourceIds: ["src:invoice"],
      sourceVersions: [{ sourceId: "src:invoice", revisionHash: "rev-1" }],
    },
    signer,
  );
  expect(result.accepted).toBe(true);
}

describe("Wave 108 OB-17 procedure retirement scope isolation", () => {
  test("Test A: harm retirement in scope:a leaves scope:b's identical procedure version active and servable across restart", () => {
    const dbPath = freshDb();
    const first = new CortexEngine({ dbPath, now: () => NOW });
    let signer!: Signer;
    try {
      const setupResult = setup(first);
      signer = setupResult.signer;
      for (const scopeId of ["scope:a", "scope:b"]) {
        approve(first, signer, scopeId, "proc:same", 1);
        trial(first, signer, scopeId, "proc:same", 1, 0);
        trial(first, signer, scopeId, "proc:same", 1, 1);
      }
      trial(first, signer, "scope:a", "proc:same", 1, 2, "harm");
      expect(
        first.listProcedureRetirementEvents("proc:same", 1, "scope:a"),
      ).toHaveLength(1);
      expect(
        first.listProcedureRetirementEvents("proc:same", 1, "scope:b"),
      ).toEqual([]);
    } finally {
      first.close();
    }

    const reopened = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const persistedA = reopened.getProcedureRestartPersistence(
        "proc:same",
        1,
        "scope:a",
      );
      expect(persistedA.activeAfterRestart).toBe(false);
      expect(persistedA.staleResurrectionBlocked).toBe(true);
      const persistedB = reopened.getProcedureRestartPersistence(
        "proc:same",
        1,
        "scope:b",
      );
      expect(persistedB.activeAfterRestart).toBe(true);
      expect(persistedB.staleResurrectionBlocked).toBe(false);
      expect(persistedB.reason).toBe("no_retirement_trigger_observed");

      const eventA = reopened.listProcedureRetirementEvents("proc:same", 1, "scope:a");
      expect(eventA).toHaveLength(1);
      expect(eventA[0]).toMatchObject({
        kind: "harm",
        scopeId: "scope:a",
        procedureId: "proc:same",
        version: 1,
      });
      expect(
        reopened.listProcedureRetirementEvents("proc:same", 1, "scope:b"),
      ).toEqual([]);

      const decisionA = selectEligibleProcedures(reopened, envFor("scope:a"), [
        candidate("scope:a", "proc:same", 1),
      ]);
      expect(decisionA.eligible).not.toContain("proc:same");
      expect(
        decisionA.withheld.find((entry) => entry.procedureId === "proc:same")
          ?.reasons.length ?? 0,
      ).toBeGreaterThan(0);

      const decisionB = selectEligibleProcedures(reopened, envFor("scope:b"), [
        candidate("scope:b", "proc:same", 1),
      ]);
      expect(decisionB.eligible).toEqual(["proc:same"]);
      expect(decisionB.eligibleVersions).toEqual([
        { procedureId: "proc:same", version: 1 },
      ]);
      expect(decisionB.withheld).toEqual([]);
    } finally {
      reopened.close();
    }
  });

  test("Test B: scope:b retirement audit entry lands only in scope:b even when scope:a has an earlier outcome for the same procedure", () => {
    const dbPath = freshDb();
    const engine = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const { signer } = setup(engine);
      trial(engine, signer, "scope:a", "proc:same", 1, 0, "success");
      trial(engine, signer, "scope:b", "proc:same", 1, 0, "harm");

      const retirementB = engine.listProcedureRetirementEvents(
        "proc:same",
        1,
        "scope:b",
      );
      expect(retirementB).toHaveLength(1);
      const eventIdB = retirementB[0]!.eventId;
      expect(eventIdB).toBe("p95-retirement:scope:b:proc:same:v1:harm");

      const auditsA = engine.listAuditEntries("scope:a");
      const auditsB = engine.listAuditEntries("scope:b");
      const retirementInA = auditsA.filter(
        (entry) => entry.entryType === "procedure.retirement",
      );
      const retirementInB = auditsB.filter(
        (entry) => entry.entryType === "procedure.retirement",
      );
      expect(retirementInA).toEqual([]);
      expect(auditsA.some((entry) => entry.targetId === eventIdB)).toBe(false);
      expect(retirementInB).toHaveLength(1);
      expect(retirementInB[0]).toMatchObject({
        scopeId: "scope:b",
        entryType: "procedure.retirement",
        targetId: eventIdB,
      });
      expect(retirementInB[0]?.metadata?.["scopeId"]).toBe("scope:b");
      expect(retirementInB[0]?.metadata?.["procedureId"]).toBe("proc:same");
      expect(retirementInB[0]?.metadata?.["kind"]).toBe("harm");
      expect(engine.verifyAuditChain().ok).toBe(true);
    } finally {
      engine.close();
    }
  });

  test("Test C: legacy p81_procedure_retirements table without scope_id upgrades cleanly and preserves scoped legacy isolation", () => {
    const dbPath = freshDb();
    const legacyEvent = {
      eventId: "p95-retirement:scope:a:proc:legacy:v1:harm",
      procedureId: "proc:legacy",
      version: 1,
      kind: "harm",
      recordedAtMs: NOW,
    };
    const legacy = new Database(dbPath);
    try {
      legacy.exec(`CREATE TABLE p81_procedure_retirements (
        event_id TEXT PRIMARY KEY,
        procedure_id TEXT,
        source_id TEXT,
        kind TEXT NOT NULL,
        record_json TEXT NOT NULL,
        recorded_at INTEGER NOT NULL
      )`);
      legacy
        .prepare(
          `INSERT INTO p81_procedure_retirements
           (event_id, procedure_id, source_id, kind, record_json, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          legacyEvent.eventId,
          legacyEvent.procedureId,
          null,
          legacyEvent.kind,
          JSON.stringify(legacyEvent),
          legacyEvent.recordedAtMs,
        );
    } finally {
      legacy.close();
    }

    const upgraded = new CortexEngine({ dbPath, now: () => NOW });
    try {
      const columns = upgraded.writeGateway.all<{ name: string }>(
        "PRAGMA table_info(p81_procedure_retirements)",
      );
      expect(columns.some((column) => column.name === "scope_id")).toBe(true);
      expect(
        upgraded
          .writeGateway
          .all<{ name: string }>(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?",
            ["idx_p81_procedure_retirements_scope"],
          )
          .some((row) => row.name === "idx_p81_procedure_retirements_scope"),
      ).toBe(true);

      const eventsA = upgraded.listProcedureRetirementEvents(
        "proc:legacy",
        1,
        "scope:a",
      );
      expect(eventsA).toHaveLength(1);
      expect(eventsA[0]).toMatchObject({
        eventId: legacyEvent.eventId,
        scopeId: "scope:a",
      });
      expect(
        upgraded.listProcedureRetirementEvents("proc:legacy", 1, "scope:b"),
      ).toEqual([]);
      expect(
        upgraded.getProcedureRestartPersistence("proc:legacy", 1, "scope:a")
          .activeAfterRestart,
      ).toBe(false);
      expect(
        upgraded.getProcedureRestartPersistence("proc:legacy", 1, "scope:b")
          .activeAfterRestart,
      ).toBe(true);

      const row = upgraded.writeGateway.get<{ scope_id: string; version: number | null }>(
        "SELECT scope_id, version FROM p81_procedure_retirements WHERE event_id = ?",
        [legacyEvent.eventId],
      );
      expect(row?.scope_id).toBe("");
      expect(row?.version).toBeNull();
    } finally {
      upgraded.close();
    }
  });
});
