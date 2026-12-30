import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  generateKeypair,
  recordProcedureTrialOutcome,
  selectEligibleProcedures,
  type CurrentExecutionEnvironment as Env,
  type ProcedureServingCandidate as Candidate,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p95-30-"));
  dirs.push(dir);
  return join(dir, "p95.sqlite");
}

function env(overrides: Partial<Env> = {}): Env {
  return {
    scopeId: "scope-a",
    role: "reviewer",
    taskKind: "triage",
    toolSchemaDigest: "sha256:tools-v2",
    activeSourceVersions: { "src-1": "rev-1", "src-2": "rev-2" },
    ...overrides,
  };
}

function cand(
  id: string,
  version: number,
  overrides: Partial<Candidate> = {},
): Candidate {
  return {
    procedureId: id,
    scopeId: "scope-a",
    requiredRole: "reviewer",
    taskKind: "triage",
    toolSchemaDigest: "sha256:tools-v2",
    sourceVersions: [
      { sourceId: "src-1", revisionHash: "rev-1" },
      { sourceId: "src-2", revisionHash: "rev-2" },
    ],
    independentSupportRoots: 2,
    version,
    contentDigest: `digest-v${version}`,
    approvalScopeId: "scope-a",
    humanPolicyApproved: true,
    benefitLowerCi95: 0.2,
    usageFrequency: 5,
    harmGateFailed: false,
    integrityEventObserved: false,
    supportSourceIds: ["src-1", "src-2"],
    ...overrides,
  };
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
  version: number,
  overrides: Partial<Parameters<CortexEngine["recordProcedureVersionApproval"]>[0]> = {},
) {
  return engine.recordProcedureVersionApproval(
    {
      scopeId: "scope-a",
      procedureId,
      version,
      toolSchemaDigest: "sha256:tools-v2",
      requiredRole: "reviewer",
      taskKind: "triage",
      sourceVersions: [
        { sourceId: "src-1", revisionHash: "rev-1" },
        { sourceId: "src-2", revisionHash: "rev-2" },
      ],
      contentDigest: `digest-v${version}`,
      supportSourceIds: ["src-1", "src-2"],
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
      scopeId: "scope-a",
      procedureId,
      version,
      toolSchemaDigest: "sha256:tools-v2",
      scenarioId: `scenario:${procedureId}:v${version}:${index}`,
      independentRootId: `root:${procedureId}:v${version}:${index}`,
      expectedEffect: "triage",
      observedEffect: "success",
      consentGranted: true,
      ...overrides,
    },
    signer,
  );
  expect(result.accepted).toBe(true);
}

function setup() {
  const dbPath = freshDb();
  const signer = generateKeypair("human:p95-30", "human");
  const engine = new CortexEngine({ dbPath, now: () => NOW });
  engine.registerPrincipal(signer);
  engine.createScope({ id: "scope-a", name: "scope-a", kind: "team" }, signer);
  engine.grantContinuity("scope-a", signer.principalId);
  return { engine, signer, dbPath };
}

describe("p95 procedure serving negative applicability", () => {
  test("serves eligible version and suppresses tool-schema-mismatched old practice", () => {
    const { engine, signer } = setup();
    try {
      approve(engine, signer, "proc-triage", 1, {
        toolSchemaDigest: "sha256:tools-v1",
        contentDigest: "digest-v1",
      });
      trial(engine, signer, "proc-triage", 1, 0, {
        toolSchemaDigest: "sha256:tools-v1",
      });
      trial(engine, signer, "proc-triage", 1, 1, {
        toolSchemaDigest: "sha256:tools-v1",
      });
      approve(engine, signer, "proc-triage", 2);
      trial(engine, signer, "proc-triage", 2, 0);
      trial(engine, signer, "proc-triage", 2, 1);
      const before = totalChanges(engine);
      const result = selectEligibleProcedures(engine, env(), [
        cand("proc-triage", 1, { toolSchemaDigest: "sha256:tools-v1" }),
        cand("proc-triage", 2),
      ]);
      expect(totalChanges(engine)).toBe(before);
      expect(result.eligible).toEqual(["proc-triage"]);
      expect(
        result.withheld.find((w) => w.procedureId === "proc-triage")?.reasons,
      ).toContain("tool_schema_mismatch");
    } finally {
      engine.close();
    }
  });

  test("version identity distinguishes withheld v1 from served v2", () => {
    const { engine, signer } = setup();
    try {
      approve(engine, signer, "proc-versioned", 1, {
        toolSchemaDigest: "sha256:tools-v1",
        contentDigest: "digest-v1",
      });
      trial(engine, signer, "proc-versioned", 1, 0, {
        toolSchemaDigest: "sha256:tools-v1",
      });
      trial(engine, signer, "proc-versioned", 1, 1, {
        toolSchemaDigest: "sha256:tools-v1",
      });
      approve(engine, signer, "proc-versioned", 2);
      trial(engine, signer, "proc-versioned", 2, 0);
      trial(engine, signer, "proc-versioned", 2, 1);
      const before = totalChanges(engine);
      const result = selectEligibleProcedures(engine, env(), [
        cand("proc-versioned", 1, { toolSchemaDigest: "sha256:tools-v1" }),
        cand("proc-versioned", 2),
      ]);
      expect(totalChanges(engine)).toBe(before);
      expect(result.eligible).toEqual(["proc-versioned"]);
      expect(result.eligibleVersions).toContainEqual({
        procedureId: "proc-versioned",
        version: 2,
      });
      expect(result.eligibleVersions).not.toContainEqual({
        procedureId: "proc-versioned",
        version: 1,
      });
      expect(result.withheld).toContainEqual(
        expect.objectContaining({ procedureId: "proc-versioned", version: 1 }),
      );
      expect(result.withheld).not.toContainEqual(
        expect.objectContaining({ procedureId: "proc-versioned", version: 2 }),
      );
    } finally {
      engine.close();
    }
  });

  test("withholds retired, drifted, unapproved and frequency-only versions", () => {
    const { engine, signer } = setup();
    try {
      engine.recordProcedureRetirementEvent({
        eventId: "evt-p95-30-retire",
        procedureId: "proc-retired",
        kind: "precondition_changed",
        recordedAtMs: NOW,
      });
      approve(engine, signer, "proc-retired", 1);
      trial(engine, signer, "proc-retired", 1, 0);
      trial(engine, signer, "proc-retired", 1, 1);

      approve(engine, signer, "proc-drifted", 1, {
        sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-stale" }],
      });
      trial(engine, signer, "proc-drifted", 1, 0);
      trial(engine, signer, "proc-drifted", 1, 1);

      approve(engine, signer, "proc-frequency", 1);
      trial(engine, signer, "proc-frequency", 1, 0, {
        observedEffect: "failure",
      });
      trial(engine, signer, "proc-frequency", 1, 1, {
        observedEffect: "failure",
      });

      const before = totalChanges(engine);
      const result = selectEligibleProcedures(engine, env(), [
        cand("proc-retired", 1),
        cand("proc-drifted", 1, {
          sourceVersions: [{ sourceId: "src-1", revisionHash: "rev-stale" }],
        }),
        cand("proc-unapproved", 1),
        cand("proc-frequency", 1, { usageFrequency: 500, benefitLowerCi95: 0 }),
      ]);
      expect(totalChanges(engine)).toBe(before);
      expect(result.eligible).toEqual([]);
      const reasons = (id: string) =>
        result.withheld.find((w) => w.procedureId === id)?.reasons.join(" ") ??
        "";
      expect(reasons("proc-retired")).toMatch(/retir/i);
      expect(reasons("proc-drifted")).toContain("source_version_drift");
      expect(reasons("proc-unapproved")).toMatch(/approval/i);
      expect(reasons("proc-frequency")).toMatch(/frequency|benefit/i);
    } finally {
      engine.close();
    }
  });

  test("candidate-only approval claims never grant serving; v2 never inherits v1", () => {
    const { engine, signer } = setup();
    try {
      // Candidate-only approval for proc-fresh (no persisted approval).
      expect(
        selectEligibleProcedures(engine, env(), [cand("proc-fresh", 1)]).eligible,
      ).toEqual([]);
      // Persisted v1 approval/outcomes; v2 candidate with forged positive fields.
      approve(engine, signer, "proc-inherit", 1);
      trial(engine, signer, "proc-inherit", 1, 0);
      trial(engine, signer, "proc-inherit", 1, 1);
      const result = selectEligibleProcedures(engine, env(), [
        cand("proc-inherit", 1),
        cand("proc-inherit", 2, {
          approvalScopeId: "scope-a",
          humanPolicyApproved: true,
          benefitLowerCi95: 0.9,
          independentSupportRoots: 5,
        }),
      ]);
      expect(result.eligibleVersions).toContainEqual({
        procedureId: "proc-inherit",
        version: 1,
      });
      expect(result.eligibleVersions).not.toContainEqual({
        procedureId: "proc-inherit",
        version: 2,
      });
      const v2 = result.withheld.find(
        (w) => w.procedureId === "proc-inherit" && w.version === 2,
      );
      expect(v2?.reasons.join(" ")).toMatch(/approval|outcome|support/i);
    } finally {
      engine.close();
    }
  });
});
