/**
 * p93-25 negative consumer control: label selectors filter before k, and an
 * excluded parent cannot support a derived belief even when that belief itself
 * carries a selected label.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { CortexEngine, DeterministicMultilingualEmbedder, generateKeypair, type Embedder } from "../src/index.ts";
import { matchesLabels, validateLabels } from "../src/label-filter.ts";

const NOW = Date.UTC(2026, 0, 15);
const engines: CortexEngine[] = [];
afterEach(() => { while (engines.length > 0) engines.pop()?.close(); });

describe("p93 label selectors — negative controls", () => {
  test("validateLabels rejects malformed, empty, conflicting and over-budget filters", () => {
    const tooMany = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`k${i}`, `v${i}`]));
    expect(() => validateLabels(null)).toThrow();
    expect(() => validateLabels({ all: {} })).toThrow();
    expect(() => validateLabels({ all: { team: 7 } })).toThrow();
    expect(() => validateLabels({ all: { "team;drop": "ops" } })).toThrow();
    expect(() => validateLabels({ all: { team: "ops" }, none: { team: "ops" } })).toThrow();
    expect(() => validateLabels({ all: tooMany })).toThrow();
    expect(validateLabels({ all: { team: "ops" } })).toEqual({ all: { team: "ops" } });
  });

  test("matchesLabels reads only metadata.labels with AND, any and none semantics", () => {
    const all = validateLabels({ all: { team: "ops", env: "prod" } });
    expect(matchesLabels({ labels: { team: "ops", env: "prod" } }, all)).toBe(true);
    expect(matchesLabels({ team: "ops", env: "prod" }, all)).toBe(false);
    expect(matchesLabels({ labels: { team: "ops" } }, all)).toBe(false);
    const mixed = validateLabels({ any: { team: "ops", tier: "9" }, none: { region: "eu" } });
    expect(matchesLabels({ labels: { team: "ops", region: "us" } }, mixed)).toBe(true);
    expect(matchesLabels({ labels: { tier: "9", region: "us" } }, mixed)).toBe(true);
    expect(matchesLabels({ labels: { team: "ops", region: "eu" } }, mixed)).toBe(false);
    expect(matchesLabels({ labels: { team: 1 } }, validateLabels({ all: { team: "1" } }))).toBe(false);
    // Inherited prototype `labels` is never a declared metadata field.
    const inherited = Object.create({ labels: { team: "ops" } }) as Record<string, unknown>;
    expect(matchesLabels(inherited, validateLabels({ all: { team: "ops" } }))).toBe(false);
  });

  test("includeNeighbors sibling chunks respect label eligibility", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", now: () => NOW });
    engines.push(engine);
    const human = generateKeypair("human:p93-neighbor-labels", "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope({ id: "scope:p93-neighbor-labels", name: "p93 neighbor labels", kind: "team" }, human).id;
    const parent = await engine.recordEvidence({
      scopeId,
      evidenceId: "ev-neighbor-parent",
      sourceUri: "doc://p93/same",
      content: "approved deployment policy alpha",
      validAt: NOW,
      metadata: { chunkIndex: 0, labels: { team: "ops" } },
    }, human);
    await engine.recordEvidence({
      scopeId,
      evidenceId: "ev-neighbor-sales",
      sourceUri: "doc://p93/same",
      content: "SECRET SALES sibling content beta",
      validAt: NOW,
      metadata: { chunkIndex: 1, labels: { team: "sales" } },
    }, human);
    const baseline = await engine.recall({
      scopeId,
      query: "approved deployment policy alpha",
      k: 1,
      evidenceOnly: true,
      includeNeighbors: true,
    });
    expect(baseline.status).toBe("ok");
    expect(baseline.items[0]?.id).toBe(parent.id);
    expect(JSON.stringify(baseline.items[0]?.neighbors ?? [])).toContain("SECRET SALES sibling content beta");
    const filtered = await engine.recall({
      scopeId,
      query: "approved deployment policy alpha",
      k: 1,
      evidenceOnly: true,
      includeNeighbors: true,
      labels: { all: { team: "ops" } },
    });
    expect(filtered.status).toBe("ok");
    expect(filtered.items.map((item) => item.id)).toEqual([parent.id]);
    expect(JSON.stringify(filtered.items[0]?.neighbors ?? [])).not.toContain("SECRET SALES");
    expect(JSON.stringify(filtered.fencedContext)).not.toContain("SECRET SALES");
  });

  test("rare eligible row survives 205 higher-ranked label distractors before the FTS arm cap", async () => {
    class OrthoEmbedder implements Embedder {
      id = "p93-label-ortho@3";
      dim = 3;
      minCosine = 0.5;
      async embed(_text: string): Promise<Float32Array> {
        return Float32Array.from([0, 1, 0]);
      }
      async embedBatch(texts: string[]): Promise<Float32Array[]> {
        return texts.map(() => Float32Array.from([0, 1, 0]));
      }
      async embedQuery(_query: string): Promise<Float32Array> {
        return Float32Array.from([1, 0, 0]);
      }
    }
    const engine = new CortexEngine({ dbPath: ":memory:", embedder: new OrthoEmbedder(), now: () => NOW });
    engines.push(engine);
    const human = generateKeypair("human:p93-cap", "human");
    engine.registerPrincipal(human);
    const scopeId = engine.createScope({ id: "scope:p93-cap", name: "p93 label cap", kind: "team" }, human).id;
    const query = "amber quartz policy route";
    for (let i = 0; i < 205; i += 1) {
      await engine.recordEvidence({
        scopeId,
        evidenceId: `ev-sales-${String(i).padStart(3, "0")}`,
        sourceUri: `doc://sales/${i}`,
        content: `${query} ${query} requires two reviewers`,
        metadata: { labels: { team: "sales" } },
      }, human);
    }
    const ops = await engine.recordEvidence({
      scopeId,
      evidenceId: "ev-ops-rare",
      sourceUri: "doc://ops/approval",
      content: `${query} plus padding words padding words padding words`,
      metadata: { labels: { team: "ops" } },
    }, human);
    const baseline = await engine.recall({ scopeId, query, k: 1, evidenceOnly: true });
    expect(baseline.items[0]?.id).not.toBe(ops.id);
    const filtered = await engine.recall({
      scopeId,
      query,
      k: 1,
      evidenceOnly: true,
      labels: { all: { team: "ops" } },
    });
    expect(filtered.status).toBe("ok");
    expect(filtered.items.map((item) => item.id)).toEqual([ops.id]);
  });

  test("engine.recall drops high-rank distractors before k and excluded-parent beliefs", async () => {
    const engine = new CortexEngine({ dbPath: ":memory:", embedder: new DeterministicMultilingualEmbedder(256), now: () => NOW });
    engines.push(engine);
    const human = generateKeypair("human:p93", "human");
    const agent = generateKeypair("agent:p93", "agent", "model:p93", human.principalId);
    engine.registerPrincipal(human); engine.registerPrincipal(agent);
    const scopeId = engine.createScope({ id: "scope:p93-labels", name: "p93 labels", kind: "team" }, human).id;
    const query = "Zephyr approval desk policy";
    const financeQuote = "Zephyr approval desk policy requires finance sign-off.";
    const finance = await engine.recordEvidence({ scopeId, content: `${financeQuote} ${query} ${query}.`,
      sourceUri: "doc://p93/finance", metadata: { labels: { team: "finance" } } }, human);
    const ops = await engine.recordEvidence({ scopeId, content: `${query} for operations.`,
      sourceUri: "doc://p93/ops", metadata: { labels: { team: "ops" } } }, human);
    const leaked = await engine.assertBelief({ scopeId, kind: "fact", claimKey: "p93.derived.finance",
      content: financeQuote, derivedFrom: [finance.id], quotes: [financeQuote],
      metadata: { labels: { team: "ops" } } }, agent);
    const baseline = await engine.recall({ scopeId, query, k: 1 });
    expect(baseline.items).toHaveLength(1);
    expect([finance.id, leaked.id]).toContain(baseline.items[0]!.id);
    const filtered = await engine.recall({ scopeId, query, k: 1, labels: { all: { team: "ops" } } });
    expect(filtered.items.map((item) => item.id)).toEqual([ops.id]);
    const wide = await engine.recall({ scopeId, query, k: 5, labels: { all: { team: "ops" } } });
    expect(wide.items.map((item) => item.id)).toEqual([ops.id]);
    expect(filtered.fencedContext).not.toContain("finance sign-off");
  });
});
