import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, admitLearningText, generateKeypair } from "../src/index.ts";
const T0 = Date.UTC(2026, 11, 28, 12), dirs: string[] = [], engines: CortexEngine[] = [];
const clean = "Route ordinary parcels to Blue; keep this sentence verbatim.";
const email = "dispatch.lead@example.test", secret = "hunter-synthetic-9", marker = "[[private:synthetic routing tail]]";
const admitted = `${clean} Contact ${email} password=${secret} note ${marker}`;
const raws = [email, secret, "synthetic routing tail"];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
describe("learning privacy minimization keeps clean content verbatim", () => {
  test("clean admission stays verbatim and unsafe markers fail without leaking", () => {
    expect(admitLearningText(clean, "reject")).toBe(clean);
    expect(admitLearningText(clean, "minimize")).toBe(clean);
    const minimized = admitLearningText(admitted, "minimize");
    expect(minimized).toContain(clean);
    expect(minimized).toContain("[redacted]");
    for (const raw of raws) expect(minimized).not.toContain(raw);
    let message = "";
    try { admitLearningText(`ok ${email} [[vault:${secret}`, "minimize"); } catch (error) { message = String(error); }
    expect(message).not.toBe("");
    for (const raw of raws) expect(message).not.toContain(raw);
    expect(() => admitLearningText(admitted, "reject")).toThrow();
    expect(() => admitLearningText("unclosed [[private:tail", "reject")).toThrow();
  });

  test("staged promotion keeps minimized evidence and audit free of raw marked text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p91-22-"));
    dirs.push(dir);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
    engines.push(engine);
    const human = generateKeypair("human:p91-22", "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope({ name: "p91-22 private", kind: "private" }, human).id;
    engine.grantContinuity(scopeId, human.principalId);
    engine.configureLearning(scopeId, { purposes: ["stage", "promote"], ttlMs: 60_000, privacy: "minimize" }, human);
    const sessionId = "sess-p91-22";
    const appended = engine.appendLearningEvents({ scopeId, sessionId, consent: true, events: [
      { eventId: "evt-marked", sequence: 1, role: "user", content: admitted, timestamp: T0, final: true },
      { eventId: "evt-clean", sequence: 2, role: "user", content: clean, timestamp: T0, final: true },
    ] }, human);
    expect(appended.cursor).toBe(2);
    expect(appended.receipts.map((r) => r.status)).toEqual(["staged", "staged"]);
    const evidenceIds: string[] = [];
    for (const receipt of appended.receipts) {
      if (!receipt.revision) throw new Error("staged receipt missing revision");
      evidenceIds.push((await engine.promoteLearningEvent({ scopeId, sessionId, eventId: receipt.eventId, revision: receipt.revision, consent: true }, human)).evidenceId);
    }
    const contents = evidenceIds.map((id) => engine.getEvidence(id)?.content ?? "");
    expect(contents[0]).toContain(clean);
    expect(contents[1]).toBe(clean);
    const audit = JSON.stringify(engine.listAuditEntries(scopeId));
    for (const raw of raws) {
      expect(contents[0]).not.toContain(raw);
      expect(audit).not.toContain(raw);
    }
  });
});
