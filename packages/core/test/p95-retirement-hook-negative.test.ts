import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CortexEngine, auditSuccessorEfficacyInheritance, bindExposureToProcedureVersion,
  generateKeypair, triggerProcedureRetirementOnChange,
} from "../src/index.ts";
const NOW = 1_700_000_000_000;
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function tempDb(): string { const dir = mkdtempSync(join(tmpdir(), "cortex-p95-32-")); dirs.push(dir); return join(dir, "cortex.sqlite"); }
const policyFor = (scopeId: string) => ({ allowedScopeIds: [scopeId], consentGranted: true });
describe("p95-32 old version cannot inherit new approval", () => {
  test("retirement persists across restart, keeps siblings, blocks approval transfer", () => {
    const dbPath = tempDb();
    const signer = generateKeypair("human:p95-32", "human");
    const target = "proc:routing@v1";
    const sibling = "proc:billing@v1";
    const first = new CortexEngine({ dbPath, now: () => NOW });
    let scopeId = "";
    try {
      first.registerPrincipal(signer);
      const scope = first.createScope({ name: "p95 retirement", kind: "private" }, signer);
      scopeId = scope.id; const policy = policyFor(scope.id);
      const seed = (procedureId: string, nowMs: number) => first.recordProcedureOutcome({ policy, scopeId: scope.id, procedureId, version: 1, outcome: "success", nowMs }, signer);
      seed(target, NOW); seed(sibling, NOW + 1);
      const harmed = triggerProcedureRetirementOnChange(first, {
        scopeId: scope.id, procedureId: target, reason: "harm", triggeredAt: NOW + 100 }, signer);
      expect([harmed.retiredIds.includes(target), harmed.retiredIds.includes(sibling), harmed.retainedIds.includes(sibling)])
        .toEqual([true, false, true]);
      expect(first.listProcedureRetirementEvents(target)[0]).toMatchObject({
        procedureId: target, kind: "harm", recordedAtMs: NOW + 100 });
      const cases = [
        ["source_withdrawn", "source_removed", { sourceId: "source:invoice" }],
        ["precondition_changed", "precondition_changed", {}],
        ["unresolved_conflict", "contested", {}],
      ] as const;
      for (const [index, [reason, kind, extra]] of cases.entries()) {
        const procedureId = `proc:${reason}`;
        seed(procedureId, NOW + 2 + index);
        const result = triggerProcedureRetirementOnChange(first, {
          scopeId: scope.id, procedureId, reason, ...extra, triggeredAt: NOW + 110 + index }, signer);
        expect([result.retiredIds.includes(procedureId), result.retiredIds.includes(sibling),
          first.listProcedureRetirementEvents(procedureId)[0]?.kind]).toEqual([true, false, kind]);
      }
    } finally { first.close(); }
    const reopened = new CortexEngine({ dbPath, now: () => NOW + 200 });
    try {
      for (const retiredId of [target, "proc:source_withdrawn", "proc:precondition_changed", "proc:unresolved_conflict"]) {
        const persistence = reopened.getProcedureRestartPersistence(retiredId);
        expect([persistence.activeAfterRestart, persistence.staleResurrectionBlocked]).toEqual([false, true]);
      }
      expect(reopened.getProcedureRestartPersistence(sibling).activeAfterRestart).toBe(true);
      reopened.recordProcedureOutcome({ policy: policyFor(scopeId), scopeId,
        procedureId: target, version: 2, outcome: "success", nowMs: NOW + 200 }, signer);
      const oldRevision = { procedureId: target, version: 1, contentDigest: "v1", parentVersion: null, supportBasisIds: ["root:a", "root:b"] };
      const successor = { procedureId: target, version: 2, contentDigest: "v2", parentVersion: 1, supportBasisIds: ["root:c"] };
      const exposure = bindExposureToProcedureVersion({ exposureId: "exposure-successor", revision: successor, outcome: "success" });
      const inherited = auditSuccessorEfficacyInheritance([exposure], oldRevision);
      expect([inherited.currentVersionExposureCount, inherited.currentSuccessRate, inherited.inheritedFromObsoleteBlocked])
        .toEqual([0, null, true]);
    } finally { reopened.close(); }
  });

  test("forgetting a procedure belief durably retires its procedure across reopen", async () => {
    const dbPath = tempDb();
    const signer = generateKeypair("human:p95-belief-retire", "human");
    const claimKey = "procBelief";
    const first = new CortexEngine({ dbPath, now: () => NOW });
    let scopeId = "";
    try {
      first.registerPrincipal(signer);
      const scope = first.createScope({ name: "procedure belief scope", kind: "private" }, signer);
      scopeId = scope.id;
      const evidence = await first.recordEvidence({
        scopeId,
        content: "Procedure belief source sentence.",
        sourceUri: "cortex://p95/procedure-belief",
      }, signer);
      const belief = await first.assertBelief({
        scopeId,
        kind: "procedure",
        claimKey,
        content: "Use the reviewed procedure.",
        derivedFrom: [evidence.id],
        quotes: ["Procedure belief source sentence."],
      }, signer);
      const recorded = first.recordProcedureOutcome({
        policy: { allowedScopeIds: [scopeId], consentGranted: true },
        scopeId,
        procedureId: claimKey,
        version: 1,
        outcome: "success",
        nowMs: NOW,
      }, signer);
      expect(recorded.allowed).toBe(true);
      const forgotten = first.forget({ scopeId, beliefId: belief.id, reason: "procedure withdrawn" }, signer);
      expect(forgotten.retractedBeliefIds).toContain(belief.id);
      expect(first.getProcedureRestartPersistence(claimKey)).toMatchObject({
        activeAfterRestart: false,
        staleResurrectionBlocked: true,
      });
    } finally { first.close(); }
    const reopened = new CortexEngine({ dbPath, now: () => NOW + 200 });
    try {
      expect(reopened.getProcedureRestartPersistence(claimKey)).toMatchObject({
        activeAfterRestart: false,
        staleResurrectionBlocked: true,
      });
    } finally { reopened.close(); }
  });
});
