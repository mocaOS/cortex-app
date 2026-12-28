import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, questionMembers } from "../src/index.ts";
const T0 = 1_700_000_000_000;
const dirs: string[] = [], engines: CortexEngine[] = [];
type Signer = ReturnType<typeof generateKeypair>;
afterEach(() => {
  for (const engine of engines.splice(0)) try { engine.close(); } catch {}
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function open() {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p92-19-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "core.sqlite"), now: () => T0 }); engines.push(engine);
  const human = generateKeypair("human:p92-19", "human"); engine.registerPrincipal(human);
  return { engine, human, scopeId: engine.createScope({ name: "p92-19", kind: "private" }, human).id };
}
async function claim(engine: CortexEngine, signer: Signer, scopeId: string, claimKey: string,
  content: string, id: string, time: { validAt?: number; invalidAt?: number } = {}) {
  const ev = await engine.recordEvidence(
    { scopeId, content, sourceUri: `https://example.test/${id}`, evidenceId: `ev_${id}` }, signer);
  return engine.assertBelief({ scopeId, kind: "fact", claimKey, content, beliefId: `bl_${id}`,
    derivedFrom: [ev.id], quotes: [content], ...time }, signer);
}
const must = <T,>(value: T | undefined, label: string): T => { if (!value) throw new Error(`missing ${label}`); return value; };
const section = (view: ReturnType<CortexEngine["readQuestion"]>, key: string) =>
  must(view.sections.find((entry) => entry.sectionKey === key), `section ${key}`);
test("questionMembers requires every key, exact accepted ids, interval and conflict checks", async () => {
  const { engine, human, scopeId } = open();
  const ordinary = await claim(engine, human, scopeId, "routes.ordinary", "Ordinary parcels go to Green.", "ord");
  expect(questionMembers(engine, scopeId, ["routes.ordinary", "routes.cold"], T0))
    .toEqual({ status: "unknown", beliefIds: [] });
  const cold = await claim(engine, human, scopeId, "routes.cold", "Cold parcels go to Blue.", "cold");
  const ready = questionMembers(engine, scopeId, ["routes.cold", "routes.ordinary"], T0);
  expect(ready.status).toBe("ready");
  expect([...ready.beliefIds].sort()).toEqual([ordinary.id, cold.id].sort());
  await claim(engine, human, scopeId, "routes.ordinary", "Ordinary parcels go to Blue.", "conflict");
  expect(questionMembers(engine, scopeId, ["routes.ordinary", "routes.cold"], T0).status).toBe("contested");
  const timed = await claim(engine, human, scopeId, "routes.timed", "Timed route is open.", "timed",
    { validAt: T0 + 1_000, invalidAt: T0 + 2_000 });
  expect(questionMembers(engine, scopeId, ["routes.timed"], T0).status).toBe("unknown");
  expect(questionMembers(engine, scopeId, ["routes.timed"], T0 + 1_000))
    .toEqual({ status: "ready", beliefIds: [timed.id] });
  expect(questionMembers(engine, scopeId, ["routes.timed"], T0 + 2_000).status).toBe("unknown");
});
test("readQuestion withholds text for late and conflicting claims", async () => {
  const { engine, human, scopeId } = open();
  expect(engine.defineQuestion({ scopeId, slug: "routes", title: "Routes", question: "Where do routes go?",
    sections: [{ sectionKey: "ordinary", heading: "Ordinary", claimKeys: ["routes.ordinary"] },
      { sectionKey: "cold", heading: "Cold", claimKeys: ["routes.cold"] }] }, human).revision.length).toBeGreaterThan(0);
  const initial = section(engine.readQuestion(scopeId, "routes"), "ordinary");
  expect(initial.status).not.toBe("active");
  expect(initial.text).toBeNull();
  await claim(engine, human, scopeId, "routes.cold", "Cold parcels go to Blue.", "late", { validAt: T0 + 60_000 });
  const late = section(engine.readQuestion(scopeId, "routes"), "cold");
  expect(late.status).not.toBe("active");
  expect(late.text).toBeNull();
  await claim(engine, human, scopeId, "routes.ordinary", "Ordinary parcels go to Green.", "ordq");
  await claim(engine, human, scopeId, "routes.ordinary", "Ordinary parcels go to Blue.", "ordq-conflict");
  const conflicted = section(engine.readQuestion(scopeId, "routes"), "ordinary");
  expect(conflicted.status).toBe("contested");
  expect(conflicted.text).toBeNull();
});
