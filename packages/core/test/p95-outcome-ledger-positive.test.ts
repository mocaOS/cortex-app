import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { CortexEngine, generateKeypair, recordProcedureTrialOutcome } from "../src/index.ts";
const NOW = Date.UTC(2026, 11, 28, 12);
const PROCEDURE = "procedure:intake-triage";
const dirs: string[] = [];
const engines: CortexEngine[] = [];
function setup(grant = true) {
  const dir = mkdtempSync(`${tmpdir()}/cortex-p95-outcome-`); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: `${dir}/cortex.db`, now: () => NOW }); engines.push(engine);
  const signer = generateKeypair("human:p95-outcome", "human"); engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ id: "scope:p95-outcome", name: "outcomes", kind: "team" }, signer).id;
  if (grant) engine.grantContinuity(scopeId, signer.principalId);
  return { engine, signer, scopeId };
}
type TrialInput = Parameters<typeof recordProcedureTrialOutcome>[1];
function trial(scopeId: string, overrides: Partial<TrialInput> = {}): TrialInput {
  return {
    scopeId, procedureId: PROCEDURE, version: 1, toolSchemaDigest: "sha256:tool-schema-v1",
    scenarioId: "scenario:reset-world-1", independentRootId: "root:independent-a",
    expectedEffect: "route intake to clinic", observedEffect: "success",
    consentGranted: true, ...overrides,
  };
}
function totalChanges(engine: CortexEngine): number { return Number(engine.writeGateway.get<{ n: number | bigint }>("SELECT total_changes() AS n")?.n ?? 0); }
function denied(engine: CortexEngine, input: TrialInput, signer: ReturnType<typeof generateKeypair>) {
  const result = recordProcedureTrialOutcome(engine, input, signer);
  expect(result.accepted).toBe(false); expect(result.outcomeId).toBeUndefined();
  expect(result.reason).toBeTruthy();
}
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("p95 procedure trial outcome ledger", () => {
  test("records one consented trial once and deduplicates its version-bound key", () => {
    const { engine, signer, scopeId } = setup();
    const first = recordProcedureTrialOutcome(engine, trial(scopeId), signer);
    expect(first.accepted).toBe(true); expect(first.outcomeId).toBeTruthy();
    expect(engine.listProcedureOutcomes(PROCEDURE, scopeId)).toEqual([expect.objectContaining({ scopeId, procedureId: PROCEDURE, version: 1, outcome: "success" })]);
    const replay = recordProcedureTrialOutcome(engine, trial(scopeId), signer);
    expect(replay.outcomeId === undefined || replay.outcomeId === first.outcomeId).toBe(true);
    expect(engine.listProcedureOutcomes(PROCEDURE, scopeId)).toHaveLength(1);
    const v2 = recordProcedureTrialOutcome(engine, trial(scopeId, { version: 2 }), signer);
    expect(v2.accepted).toBe(true); expect(v2.outcomeId).not.toBe(first.outcomeId);
    expect(engine.listProcedureOutcomes(PROCEDURE, scopeId)).toHaveLength(2);
  });
  test("refuses non-explicit consent with zero writes", () => {
    const { engine, signer, scopeId } = setup();
    const before = totalChanges(engine);
    denied(engine, trial(scopeId, { consentGranted: false }), signer);
    denied(engine, trial(scopeId, { consentGranted: undefined as unknown as boolean }), signer);
    expect(totalChanges(engine)).toBe(before);
    expect(engine.listProcedureOutcomes(PROCEDURE, scopeId)).toEqual([]);
  });
  test("requires a current continuity grant", () => {
    const { engine, signer, scopeId } = setup(false);
    const before = totalChanges(engine);
    denied(engine, trial(scopeId), signer);
    expect(totalChanges(engine)).toBe(before);
    expect(engine.listProcedureOutcomes(PROCEDURE, scopeId)).toEqual([]);
    engine.grantContinuity(scopeId, signer.principalId);
    const accepted = recordProcedureTrialOutcome(engine, trial(scopeId), signer);
    expect(accepted.accepted).toBe(true); expect(accepted.outcomeId).toBeTruthy();
    engine.revokeContinuity(scopeId, signer.principalId);
    denied(engine, trial(scopeId, { scenarioId: "scenario:reset-world-2" }), signer);
    expect(engine.listProcedureOutcomes(PROCEDURE, scopeId)).toHaveLength(1);
  });
});
