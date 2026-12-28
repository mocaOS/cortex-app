import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, recordProcedureTrialOutcome } from "../src/index.ts";
const NOW = 1_700_000_000_000, dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
type TrialInput = Parameters<typeof recordProcedureTrialOutcome>[1];
const changes = (e: CortexEngine) => Number(e.writeGateway.get<{ n: number | bigint }>("SELECT total_changes() AS n")?.n ?? 0);
function outcomeRows(e: CortexEngine): number {
  return e.writeGateway
    .all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND (name LIKE '%outcome%' OR name LIKE '%trial%' OR name LIKE '%ledger%')")
    .reduce((sum, { name }) => sum + Number(e.writeGateway.get<{ n: number | bigint }>(`SELECT count(*) AS n FROM "${name.replaceAll('"', '""')}"`)?.n ?? 0), 0);
}
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p95-29-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
  const signer = generateKeypair("human:p95-29", "human"); engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ name: "p95-29 negative", kind: "private" }, signer).id;
  const trial = (o: Partial<TrialInput> = {}): TrialInput => ({
    scopeId, procedureId: "proc:p95-29", version: 1, toolSchemaDigest: "sha256:tool-v1",
    scenarioId: "scenario-1", independentRootId: "root-1", expectedEffect: "success",
    observedEffect: "success", consentGranted: true, ...o,
  });
  return { engine, signer, trial };
}
describe("p95-29 outcome ledger negative", () => {
  test("missing consent writes no outcome row", () => {
    const { engine, signer, trial } = setup();
    try {
      engine.grantContinuity(trial().scopeId, signer.principalId);
      for (const consentGranted of [false, "true", 1] as unknown[]) {
        const before = changes(engine);
        const refused = recordProcedureTrialOutcome(engine, trial({ consentGranted: consentGranted as boolean }), signer);
        expect(refused.accepted).toBe(false);
        expect(typeof refused.reason).toBe("string");
        expect(refused.outcomeId).toBeUndefined();
        expect(changes(engine)).toBe(before);
      }
      expect(outcomeRows(engine)).toBe(0);
    } finally { engine.close(); }
  });
  test("missing grant refuses before persistence; granted call records once", () => {
    const { engine, signer, trial } = setup();
    try {
      const before = changes(engine);
      const refused = recordProcedureTrialOutcome(engine, trial(), signer);
      expect(refused.accepted).toBe(false);
      expect(refused.outcomeId).toBeUndefined();
      expect(changes(engine)).toBe(before);
      expect(outcomeRows(engine)).toBe(0);
      engine.grantContinuity(trial().scopeId, signer.principalId);
      const accepted = recordProcedureTrialOutcome(engine, trial(), signer);
      expect(accepted.accepted).toBe(true);
      expect((accepted.outcomeId ?? "").length).toBeGreaterThan(0);
      expect(outcomeRows(engine)).toBe(1);
      const duplicate = recordProcedureTrialOutcome(engine, trial({ independentRootId: "root-2" }), signer);
      expect(duplicate.accepted === false || duplicate.outcomeId === accepted.outcomeId).toBe(true);
      expect(outcomeRows(engine)).toBe(1);
      const next = recordProcedureTrialOutcome(engine, trial({ scenarioId: "scenario-2" }), signer);
      expect(next.accepted).toBe(true);
      expect(outcomeRows(engine)).toBe(2);
    } finally { engine.close(); }
  });
});
