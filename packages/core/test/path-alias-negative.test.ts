/** p93-27 — negative identity: homonyms and aliases stay scoped to their
 * context; ambiguous names fail closed and no alias crosses a scope boundary. */
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeValueText } from "../src/crypto.ts";
import { CortexEngine, generateKeypair, type PrincipalKeypair } from "../src/index.ts";
const NOW = 1_780_000_000_000;
const dirs: string[] = [];
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "p93-27-")); dirs.push(dir);
  const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
  const human = generateKeypair("human:p93-27", "human"); engine.registerPrincipal(human);
  const scope = (id: string) => engine.createScope({ id, name: id, kind: "private" }, human).id;
  return { engine, human, scope };
}
async function entity(engine: CortexEngine, human: PrincipalKeypair, scopeId: string, id: string, name: string, kind: string): Promise<string> {
  const evidence = await engine.recordEvidence({ scopeId, content: `${name} references its scope in ${id}.`, sourceUri: `doc://p93-27/${id}` }, human);
  engine.writeGateway.upsertEntity({ id, scopeId, name, normalizedName: normalizeValueText(name), kind, createdAt: engine.now(), createdBy: human.principalId });
  return evidence.id;
}
function link(engine: CortexEngine, scopeId: string, id: string, from: string, to: string, evidenceId: string): void {
  engine.writeGateway.insertRelation({ id, scopeId, fromEntityId: from, toEntityId: to, predicate: "MENTIONS", weight: 1, createdAt: engine.now() });
  engine.writeGateway.run("UPDATE relations SET source_evidence_ids_json = ? WHERE scope_id = ? AND id = ?", [JSON.stringify([evidenceId]), scopeId, id]);
}
function addAlias(engine: CortexEngine, scopeId: string, entityId: string, form: string): void {
  engine.writeGateway.run("INSERT INTO entity_aliases (scope_id, normalized_alias, entity_id, alias_display) VALUES (?, ?, ?, ?)", [scopeId, normalizeValueText(form), entityId, form]);
}
const paths = (engine: CortexEngine, scopeId: string, from: string, to: string) =>
  engine.findEvidencePaths(scopeId, { from, to, maxHops: 2, minGraphNodes: 1, mentionCoverage: 1 });
test("scoped alias resolves only inside its exact scope and never crosses", async () => {
  const { engine, human, scope } = setup();
  try {
    const a = scope("scope:p93-27:a"), b = scope("scope:p93-27:b");
    const evA = await entity(engine, human, a, "ent:a:moca", "Museum of Crypto Art", "organization");
    await entity(engine, human, a, "ent:a:ledger", "Ledger", "concept"); addAlias(engine, a, "ent:a:moca", "MOCA");
    link(engine, a, "rel:a:1", "ent:a:moca", "ent:a:ledger", evA);
    const evB = await entity(engine, human, b, "ent:b:foreign", "Foreign Archive", "organization");
    await entity(engine, human, b, "ent:b:ledger", "Ledger B", "concept");
    addAlias(engine, b, "ent:b:foreign", "MOCA"); addAlias(engine, b, "ent:b:foreign", "remote-only");
    link(engine, b, "rel:b:1", "ent:b:foreign", "ent:b:ledger", evB);
    expect(paths(engine, a, "Museum of Crypto Art", "Ledger").shortestPath?.nodes).toEqual(["ent:a:moca", "ent:a:ledger"]);
    const viaA = paths(engine, a, "MOCA", "Ledger");
    expect(viaA.resolvedFrom).toEqual(["ent:a:moca"]); expect(viaA.shortestPath?.nodes).toEqual(["ent:a:moca", "ent:a:ledger"]);
    const viaB = paths(engine, b, "MOCA", "Ledger B");
    expect(viaB.resolvedFrom).toEqual(["ent:b:foreign"]); expect(viaB.shortestPath?.nodes).toEqual(["ent:b:foreign", "ent:b:ledger"]);
    const cross = paths(engine, a, "remote-only", "Ledger");
    expect(cross.resolvedFrom).toEqual(["remote-only"]); expect(cross.shortestPath).toBeNull(); expect(cross.paths).toEqual([]);
  } finally { engine.close(); }
});
test("same-scope homonym name fails closed instead of merging entities", async () => {
  const { engine, human, scope } = setup();
  try {
    const a = scope("scope:p93-27:homonym");
    const evPerson = await entity(engine, human, a, "ent:a:mercury-person", "Mercury", "person");
    const evPlace = await entity(engine, human, a, "ent:a:mercury-place", "Mercury", "place");
    await entity(engine, human, a, "ent:a:target", "Target", "concept");
    link(engine, a, "rel:a:person", "ent:a:mercury-person", "ent:a:target", evPerson);
    link(engine, a, "rel:a:place", "ent:a:mercury-place", "ent:a:target", evPlace);
    const ambiguous = paths(engine, a, "Mercury", "Target");
    expect(ambiguous.resolvedFrom).toEqual(["Mercury"]);
    expect(ambiguous.resolvedFrom).not.toContain("ent:a:mercury-person");
    expect(ambiguous.resolvedFrom).not.toContain("ent:a:mercury-place");
    expect(ambiguous.shortestPath).toBeNull(); expect(ambiguous.paths).toEqual([]);
    const byId = paths(engine, a, "ent:a:mercury-person", "Target");
    expect(byId.shortestPath?.nodes).toEqual(["ent:a:mercury-person", "ent:a:target"]);
  } finally { engine.close(); }
});
