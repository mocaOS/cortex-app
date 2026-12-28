import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine,
  auditSuccessorEfficacyInheritance,
  bindExposureToProcedureVersion,
  generateKeypair,
  triggerProcedureRetirementOnChange,
} from "../src/index.ts";

const NOW = 1_700_000_000_000;
const dirs: string[] = [];
const freshDb = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p95-retire-"));
  dirs.push(dir);
  return join(dir, "retirement.sqlite");
};

function seedOutcome(engine: CortexEngine, signer: ReturnType<typeof generateKeypair>, scopeId: string, procedureId: string, version: number): void {
  const d = engine.recordProcedureOutcome({ policy: { allowedScopeIds: [scopeId], consentGranted: true }, scopeId, procedureId, version, outcome: "success", nowMs: NOW + version }, signer);
  expect(d.allowed).toBe(true);
}

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("triggerProcedureRetirementOnChange positive control", () => {
  test("retires target, preserves reviewed sibling across restart", () => {
    const dbPath = freshDb();
    const signer = generateKeypair("human:p95-retirement", "human");
    const retiredId = "proc:old-export";
    const replacementId = "proc:reviewed-replacement";
    let engine = new CortexEngine({ dbPath, now: () => NOW });
    try {
      engine.registerPrincipal(signer);
      const scope = engine.createScope({ name: "p95 retirement scope", kind: "private" }, signer);
      seedOutcome(engine, signer, scope.id, retiredId, 1);
      seedOutcome(engine, signer, scope.id, replacementId, 1);
      const result = triggerProcedureRetirementOnChange(engine, { scopeId: scope.id, procedureId: retiredId, reason: "harm", triggeredAt: NOW + 100 }, signer);
      expect(result.retiredIds).toContain(retiredId);
      expect(result.retiredIds).not.toContain(replacementId);
      expect(result.retainedIds).toContain(replacementId);
      expect(result.retainedIds).not.toContain(retiredId);
      const events = engine.listProcedureRetirementEvents(retiredId);
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe("harm");
      expect(engine.listProcedureRetirementEvents(replacementId)).toEqual([]);
    } finally { engine.close(); }

    engine = new CortexEngine({ dbPath, now: () => NOW });
    try {
      expect(engine.listProcedureRetirementEvents(retiredId)).toHaveLength(1);
      expect(engine.getProcedureRestartPersistence(retiredId)).toMatchObject({ activeAfterRestart: false, staleResurrectionBlocked: true });
      expect(engine.getProcedureRestartPersistence(replacementId)).toMatchObject({ activeAfterRestart: true, staleResurrectionBlocked: false });
      const oldRevision = { procedureId: retiredId, version: 1, contentDigest: "sha256:old", parentVersion: null, supportBasisIds: ["root-old-a", "root-old-b"] };
      const successor = { procedureId: retiredId, version: 2, contentDigest: "sha256:replacement", parentVersion: 1, supportBasisIds: ["root-new-a", "root-new-b"] };
      const lineage = auditSuccessorEfficacyInheritance([bindExposureToProcedureVersion({ exposureId: "exp-old", revision: oldRevision, outcome: "success" })], successor);
      expect(lineage.inheritedFromObsoleteBlocked).toBe(true);
      expect(lineage.currentVersionExposureCount).toBe(0);
    } finally { engine.close(); }
  });
});
