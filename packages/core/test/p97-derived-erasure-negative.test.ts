/** p97-31 negative consumer checks: forget()+rebuild cannot resurrect derived text. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import { verifyDerivedErasureClosure } from "../src/p97-derived-erasure.ts";
const T0 = 1_700_000_000_000;
const FORBIDDEN = "FORGOTTEN-7QX Renate Hütter invoice 4711";
const SIBLING = "SIBLING-KEEP-9LM theater schedule 19:30";
const dirs: string[] = [], engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
type Signer = ReturnType<typeof generateKeypair>;
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p97-31-"));
  dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => T0 });
  engines.push(engine);
  const signer = generateKeypair("human:p97-31", "human");
  engine.registerPrincipal(signer);
  const scopeId = engine.createScope({ id: "scope:p97-31", name: "p97-31", kind: "private" }, signer).id;
  return { engine, signer, scopeId };
}
async function seed(engine: CortexEngine, signer: Signer, scopeId: string, claimKey: string, content: string) {
  const evidence = await engine.recordEvidence({ scopeId, content, sourceUri: `https://ops.example.test/${claimKey}` }, signer);
  const belief = await engine.assertBelief({ scopeId, kind: "fact", claimKey, content, derivedFrom: [evidence.id], quotes: [content] }, signer);
  return { evidenceId: evidence.id, beliefId: belief.id };
}
async function forgetAndRebuild() {
  const fx = setup();
  const forgotten = await seed(fx.engine, fx.signer, fx.scopeId, "claim.forgotten", FORBIDDEN);
  const kept = await seed(fx.engine, fx.signer, fx.scopeId, "claim.kept", SIBLING);
  await fx.engine.defineQuestion({ scopeId: fx.scopeId, slug: "dispatch", title: "Dispatch", question: "What survives erasure?", sections: [
    { sectionKey: "forgotten", heading: "Forgotten", claimKeys: ["claim.forgotten"] },
    { sectionKey: "kept", heading: "Kept", claimKeys: ["claim.kept"] },
  ] }, fx.signer);
  await fx.engine.refreshQuestion(fx.scopeId, "dispatch", fx.engine.previewQuestion(fx.scopeId, "dispatch").revision, fx.signer);
  fx.engine.forget({ scopeId: fx.scopeId, evidenceId: forgotten.evidenceId, reason: "erasure request" }, fx.signer);
  await fx.engine.rebuildFromEvidence(fx.scopeId, fx.signer);
  return { ...fx, forgotten, kept };
}
describe("p97-31 derived erasure closure negative", () => {
  test("forgotten text stays erased after reindex while sibling survives", async () => {
    const { engine, scopeId, forgotten, kept } = await forgetAndRebuild();
    const snapshot = () => [engine.listAuditEntries(scopeId).length, engine.listBeliefs(scopeId).length, engine.listEvidence(scopeId).length, JSON.stringify(engine.readQuestion(scopeId, "dispatch"))];
    const before = snapshot();
    const closure = verifyDerivedErasureClosure(engine, scopeId, forgotten.evidenceId, FORBIDDEN);
    expect(closure).toEqual({ ok: true, leaks: [], survivingSiblingCount: 1 });
    expect(snapshot()).toEqual(before);
    const view = engine.readQuestion(scopeId, "dispatch");
    expect(JSON.stringify(view)).not.toContain(FORBIDDEN);
    const keptSection = view.sections.find((section) => section.sectionKey === "kept");
    expect(keptSection?.status).toBe("active");
    expect(keptSection?.supportIds).toContain(kept.beliefId);
  });
  test("surviving sibling plaintext is reported as a leak, not silently accepted", async () => {
    const { engine, scopeId, forgotten } = await forgetAndRebuild();
    const closure = verifyDerivedErasureClosure(engine, scopeId, forgotten.evidenceId, SIBLING);
    expect(closure.ok).toBe(false);
    expect(closure.leaks.length).toBeGreaterThan(0);
    expect(closure.leaks.every((leak) => leak.surface.length > 0 && leak.detail.length > 0)).toBe(true);
    expect(closure.survivingSiblingCount).toBe(1);
  });
});
