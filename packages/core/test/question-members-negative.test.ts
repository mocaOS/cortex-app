import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, questionMembers } from "../src/index.ts";
const NOW = 1_770_000_000_000, KEY = "dispatch.route#cold";
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
const changes = (e: CortexEngine) => Number((e.db.prepare("SELECT total_changes() AS n").get() as { n: number | bigint }).n);
type Signer = ReturnType<typeof generateKeypair>;
interface ClaimOpts { key?: string; validAt?: number; invalidAt?: number; sourceUri?: string; operation?: "contest"; }
function setup(name: string) {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p92-27-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
  const human = generateKeypair(`human:p92-27-${name}`, "human"); engine.registerPrincipal(human);
  return { engine, human, scopeId: engine.createScope({ id: `scope:p92-27-${name}`, name: "p92-27", kind: "private" }, human).id };
}
async function writeClaim(engine: CortexEngine, human: Signer, scopeId: string, content: string, opts: ClaimOpts = {}) {
  const ev = await engine.recordEvidence({ scopeId, content, validAt: opts.validAt, sourceUri: opts.sourceUri }, human);
  return engine.assertBelief({ scopeId, kind: "fact", claimKey: opts.key ?? KEY, content, derivedFrom: [ev.id], quotes: [content],
    ...(opts.validAt !== undefined ? { validAt: opts.validAt } : {}), ...(opts.invalidAt !== undefined ? { invalidAt: opts.invalidAt } : {}), ...(opts.operation !== undefined ? { operation: opts.operation } : {}) }, human);
}
test("late conflicting accepted claims are contested in either arrival order with no read writes", async () => {
  for (const [early, late] of [["Blue", "Green"], ["Green", "Blue"]] as const) {
    const { engine, human, scopeId } = setup(`order-${early.toLowerCase()}`);
    try {
      const first = await writeClaim(engine, human, scopeId, `Cold parcels route via ${early}.`);
      const before = changes(engine), ready = questionMembers(engine, scopeId, [KEY], NOW);
      expect(changes(engine)).toBe(before); expect(ready).toEqual({ status: "ready", beliefIds: [first.id] });
      const second = await writeClaim(engine, human, scopeId, `Cold parcels route via ${late}.`, { validAt: NOW - 1000 }), contested = questionMembers(engine, scopeId, [KEY], NOW);
      expect(contested.status).toBe("contested"); expect(contested.beliefIds).toEqual(expect.arrayContaining([first.id, second.id]));
      expect(questionMembers(engine, scopeId, [KEY, "dispatch.route#missing"], NOW).status).toBe("unknown");
    } finally { engine.close(); }
  }
});
test("readQuestion fences late conflict without stale text and refresh keeps it contested", async () => {
  const { engine, human, scopeId } = setup("read");
  try {
    await writeClaim(engine, human, scopeId, "Cold parcels route via Green.");
    engine.defineQuestion({ scopeId, slug: "routes", title: "Routes", question: "Where do cold parcels route?",
      sections: [{ sectionKey: "cold", heading: "Cold", claimKeys: [KEY] }] }, human);
    const preview = engine.previewQuestion(scopeId, "routes");
    const refreshed = await engine.refreshQuestion(scopeId, "routes", preview.revision, human);
    const active = refreshed.sections.find((s) => s.sectionKey === "cold"); expect(active?.status).toBe("active"); expect(active?.text).toBeTruthy();
    await writeClaim(engine, human, scopeId, "Cold parcels route via Blue.", { validAt: NOW - 1000 });
    const before = changes(engine), view = engine.readQuestion(scopeId, "routes"), nextPreview = engine.previewQuestion(scopeId, "routes");
    expect(changes(engine)).toBe(before);
    const fenced = view.sections.find((s) => s.sectionKey === "cold"); expect(fenced?.text).toBeNull(); expect(fenced?.status).not.toBe("active");
    const after = await engine.refreshQuestion(scopeId, "routes", nextPreview.revision, human);
    const contested = after.sections.find((s) => s.sectionKey === "cold"); expect(contested?.status).toBe("contested"); expect(contested?.text).toBeNull();
  } finally { engine.close(); }
});
test("questionMembers requires every live accepted exact key in scope and rejects dissent", async () => {
  const { engine, human, scopeId } = setup("scope");
  const other = engine.createScope({ id: "scope:p92-27-other", name: "other", kind: "private" }, human).id;
  try {
    await writeClaim(engine, human, other, "Cold parcels route via Green.");
    expect(questionMembers(engine, scopeId, [KEY], NOW).status).toBe("unknown");
    const live = await writeClaim(engine, human, scopeId, "Ordinary parcels route via Blue.", { key: "dispatch.route#ordinary" });
    expect(questionMembers(engine, scopeId, ["dispatch.route#ordinary"], NOW)).toEqual({ status: "ready", beliefIds: [live.id] });
    await writeClaim(engine, human, scopeId, "Expired parcels route via Red.", { key: "dispatch.route#expired", validAt: NOW - 10_000, invalidAt: NOW - 5_000 });
    expect(questionMembers(engine, scopeId, ["dispatch.route#expired"], NOW).status).toBe("unknown"); // time window closed
    const withdrawn = await writeClaim(engine, human, scopeId, "Withdrawn parcels route via Red.", { key: "dispatch.route#withdrawn" }); engine.forget({ scopeId, beliefId: withdrawn.id, reason: "withdrawn" }, human);
    expect(questionMembers(engine, scopeId, ["dispatch.route#withdrawn"], NOW).status).toBe("unknown");
    expect(questionMembers(engine, scopeId, ["dispatch.route#ordinary", "dispatch.route#missing"], NOW).status).toBe("unknown"); // all keys required
    const accepted = await writeClaim(engine, human, scopeId, "Refrigerated parcels route via Blue.", { key: KEY });
    const dissent = await writeClaim(engine, human, scopeId, "Refrigerated parcels route via Blue.", { key: KEY, sourceUri: "https://dissent.example/cold", operation: "contest" });
    const mixed = questionMembers(engine, scopeId, [KEY], NOW);
    expect(mixed.status).toBe("contested"); expect(mixed.beliefIds).toEqual(expect.arrayContaining([accepted.id, dissent.id])); // accepted cannot outvote contested
  } finally { engine.close(); }
});
