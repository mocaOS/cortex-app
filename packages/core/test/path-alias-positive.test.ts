import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair, type Embedder } from "../src/index.ts";
const NOW = 1_700_000_000_000, MODEL = "test:p93-19";
const CONTENT = "Museum of Crypto Art works with Collectors Collective.";
const engines: CortexEngine[] = [], dirs: string[] = [];
afterEach(() => {
  for (const e of engines.splice(0)) e.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const embedder: Embedder = {
  id: "test-local-p93@3", dim: 3,
  embed: async () => new Float32Array([1, 0, 0]),
  embedBatch: async (texts) => texts.map(() => new Float32Array([1, 0, 0])),
};
type Fx = { engine: CortexEngine; human: ReturnType<typeof generateKeypair> };
function setup(): Fx {
  const dir = mkdtempSync(join(tmpdir(), "cortex-p93-19-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "core.sqlite"), embedder, now: () => NOW }); engines.push(engine);
  const human = generateKeypair("human:p93-19", "human"); engine.registerPrincipal(human);
  return { engine, human };
}
async function seed(fx: Fx, label: string) {
  const scope = fx.engine.createScope({ name: `p93 ${label}`, kind: "team" }, fx.human);
  const ev = await fx.engine.recordEvidence({ scopeId: scope.id, content: CONTENT }, fx.human);
  const partner = fx.engine.enrichmentStore.upsertEnrichedEntity({ scopeId: scope.id, name: "Collectors Collective", kind: "Organization", evidenceIds: [ev.id], modelId: MODEL });
  return { scopeId: scope.id, ev, partner };
}
function orgWithRelation(fx: Fx, scopeId: string, evId: string, partnerId: string, name: string, aliases: string[] = []) {
  const store = fx.engine.enrichmentStore;
  const org = store.upsertEnrichedEntity({ scopeId, name, kind: "Organization", ...(aliases.length ? { aliases } : {}), evidenceIds: [evId], modelId: MODEL });
  store.upsertEnrichedRelation({ scopeId, fromEntityId: org.id, toEntityId: partnerId, predicate: "WORKS_WITH", evidenceIds: [evId] });
  return org;
}
describe("p93-19 evidence path entity aliases", () => {
  test("alias resolves to canonical entity and its cited path", async () => {
    const fx = setup(); const { scopeId, ev, partner } = await seed(fx, "alias");
    const org = orgWithRelation(fx, scopeId, ev.id, partner.id, "Museum of Crypto Art", ["MOCA"]);
    const r = fx.engine.findEvidencePaths(scopeId, { from: "MOCA", to: "Collectors Collective", maxHops: 2 });
    expect([r.resolvedFrom, r.resolvedTo]).toEqual([[org.id], [partner.id]]);
    expect(r.shortestPath?.nodes).toEqual([org.id, partner.id]);
    expect(r.shortestPath?.edges[0]?.evidenceId).toBe(ev.id);
  });
  test("alias resolution is scope-exact with no cross-scope leak", async () => {
    const fx = setup();
    const a = await seed(fx, "a");
    const aOrg = orgWithRelation(fx, a.scopeId, a.ev.id, a.partner.id, "Museum of Crypto Art", ["MOCA"]);
    const b = await seed(fx, "b");
    const bOrg = orgWithRelation(fx, b.scopeId, b.ev.id, b.partner.id, "Museum of Crypto Art");
    expect(bOrg.id).not.toBe(aOrg.id);
    const inA = fx.engine.findEvidencePaths(a.scopeId, { from: "MOCA", to: "Collectors Collective", maxHops: 2 });
    expect([inA.resolvedFrom, inA.shortestPath?.nodes]).toEqual([[aOrg.id], [aOrg.id, a.partner.id]]);
    const inB = fx.engine.findEvidencePaths(b.scopeId, { from: "MOCA", to: "Collectors Collective", maxHops: 2 });
    expect([inB.resolvedFrom, inB.shortestPath]).toEqual([["MOCA"], null]);
  });
  test("ambiguous name and alias collision fails closed", async () => {
    const fx = setup(); const { scopeId, ev, partner } = await seed(fx, "ambiguous");
    const named = orgWithRelation(fx, scopeId, ev.id, partner.id, "MOCA");
    const aliased = orgWithRelation(fx, scopeId, ev.id, partner.id, "Museum of Crypto Art", ["MOCA"]);
    expect(named.id).not.toBe(aliased.id);
    const r = fx.engine.findEvidencePaths(scopeId, { from: "MOCA", to: partner.id, maxHops: 2 });
    expect([r.resolvedFrom, r.shortestPath]).toEqual([["MOCA"], null]);
  });
});
