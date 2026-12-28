import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CortexEngine, generateKeypair } from "../src/index.ts";
import { matchesLabels, validateLabels, type LabelFilter } from "../src/label-filter.ts";

const NOW = Date.UTC(2026, 0, 15);
const engines: CortexEngine[] = [];
const dirs: string[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.close(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const pairs = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, `v${i}`]));
describe("p93-17 label selector validation", () => {
  test("normalizes valid groups and rejects malformed, empty, conflicting and oversized selectors", () => {
    const valid: LabelFilter = { all: { team: "ops", "env.name": "prod" }, any: { region: "eu" }, none: { team: "sales" } };
    expect(validateLabels(valid)).toEqual(valid);
    expect(validateLabels({ all: pairs(16) })).toEqual({ all: pairs(16) });
    const bad: unknown[] = [null, [], { unknown: { team: "ops" } }, { all: {} }, { any: {} }, { all: { team: "ops" }, none: { team: "ops" } },
      { all: { "bad key": "ops" } }, { all: { team: "" } }, { all: { team: 7 } }, { any: ["team"] }, { all: pairs(16), any: { extra: "x" } }];
    for (const candidate of bad) expect(() => validateLabels(candidate)).toThrow();
  });
  test("matches exact metadata.labels values only under all/any/none semantics", () => {
    const labels: LabelFilter = { all: { team: "ops" }, any: { env: "prod", region: "eu" }, none: { status: "draft" } };
    expect(matchesLabels({ labels: { team: "ops", env: "prod" } }, labels)).toBe(true);
    expect(matchesLabels({ labels: { team: "ops", region: "eu", status: "active" } }, labels)).toBe(true);
    expect(matchesLabels({ labels: { team: "ops", env: "prod", status: "draft" } }, labels)).toBe(false);
    expect(matchesLabels({ labels: { env: "prod" } }, labels)).toBe(false);
    expect(matchesLabels({ team: "ops", env: "prod" }, labels)).toBe(false);
    expect(matchesLabels({ labels: { team: "ops", env: 7 } }, { all: { team: "ops" }, any: { env: "7" } })).toBe(false);
    expect(matchesLabels({ labels: {} }, { none: { status: "draft" } })).toBe(true);
  });
});
describe("p93-17 labels through engine.recall", () => {
  test("rare eligible result survives top-one and derived items need fully eligible parents", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cortex-p93-17-"));
    dirs.push(dir);
    const engine = new CortexEngine({ dbPath: join(dir, "cortex.db"), now: () => NOW });
    engines.push(engine);
    const human = generateKeypair("human:p93-17", "human"); engine.registerPrincipal(human);
    const { id: scopeId } = engine.createScope({ name: "p93 labels", kind: "team" }, human);
    const query = "deployment approval policy";
    const sales = await Promise.all([0, 1, 2].map((i) => engine.recordEvidence({ scopeId, evidenceId: `ev-sales-${i}`,
      sourceUri: `doc://sales/${i}`, content: `${query} ${query} requires two reviewers`, metadata: { labels: { team: "sales" } } }, human)));
    const ops = await engine.recordEvidence({ scopeId, evidenceId: "ev-ops", sourceUri: "doc://ops/approval",
      content: `archive note mentioning ${query} for regional handoff procedures and quarterly audits`, metadata: { labels: { team: "ops" } } }, human);
    const orphan = await engine.assertBelief({ scopeId, beliefId: "belief-orphan", kind: "fact", claimKey: "approval.orphan",
      content: `${query} ${query} sales exception`, derivedFrom: [ops.id, sales[0]!.id], quotes: [query], metadata: { labels: { team: "ops" } } }, human);
    const supported = await engine.assertBelief({ scopeId, beliefId: "belief-supported", kind: "fact", claimKey: "approval.supported",
      content: `${query} ${query} ops scope`, derivedFrom: [ops.id], quotes: [query], metadata: { labels: { team: "ops" } } }, human);
    const baseline = await engine.recall({ scopeId, query, k: 1 });
    expect([ops.id, supported.id]).not.toContain(baseline.items[0]?.id);
    const top = await engine.recall({ scopeId, query, k: 1, labels: { all: { team: "ops" } } });
    expect(top.items).toHaveLength(1);
    expect([ops.id, supported.id]).toContain(top.items[0]!.id);
    const filtered = await engine.recall({ scopeId, query, k: 5, labels: { all: { team: "ops" } } });
    const ids = filtered.items.map((item) => item.id);
    expect(ids).toContain(ops.id);
    expect(ids).toContain(supported.id);
    expect(ids).not.toContain(orphan.id);
    for (const item of sales) expect(ids).not.toContain(item.id);
  });
});
