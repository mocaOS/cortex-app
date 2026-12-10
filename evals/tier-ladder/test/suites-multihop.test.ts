import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

import { resolveCacheDir } from "../../benchmarks/src/fetch.ts";
import { findLeaks } from "../src/report.ts";
import {
  CROSSDOC_DOMAINS,
  EXTENDED_DOC_BUDGET,
  EXTENDED_SCALE_QUOTAS,
  EXTENDED_SUITE_ORDER,
  SYNTHESIS_TYPES,
  extendedDocumentSourceUri,
  hiddenBridgeDocId,
  loadExtendedSuite,
  loadExtendedSuites,
  redundancyAt8,
  scoreCrossdocSynthesis,
  scoreMultihopHiddenBridge,
  themeCoverageAt8,
  type ExtendedSuiteSlice,
  type SynthesisType,
} from "../src/suites-multihop.ts";

const DOC_BUDGET = EXTENDED_DOC_BUDGET;

const NO_CACHE = "/nonexistent-cortex-bench-cache";
const MUSIQUE_FILE = "musique_ans_v1.0_dev.jsonl";
const cacheDir = resolveCacheDir();
const hasMusiqueCache = existsSync(join(cacheDir, MUSIQUE_FILE));

async function fallbackMultihop(scale: "quick" | "standard" = "standard"): Promise<ExtendedSuiteSlice> {
  return loadExtendedSuite("multihop_hidden_bridge", {
    scale,
    cacheDir: NO_CACHE,
    strictCache: false,
  });
}

function idSignature(slice: ExtendedSuiteSlice): string[] {
  return [...slice.docs.map((doc) => doc.id), ...slice.queries.map((query) => query.id)];
}

function hex64(value: string): boolean {
  return /^[0-9a-f]{64}$/u.test(value);
}

/**
 * Cortex's `recordEvidenceBatch` is content-addressed: a document whose
 * `content_hash` is already ingested is silently skipped. A suite that
 * advertised two ids for the same `(title, text)` would therefore ship
 * unreachable `required` ids, so every `multihop_hidden_bridge` document must
 * carry 100% unique content and a content-derived id.
 */
function expectUniqueContent(slice: ExtendedSuiteSlice): void {
  const contents = slice.docs.map((doc) => `${doc.title}. ${doc.text}`);
  expect(new Set(contents).size).toBe(contents.length);
  const ids = slice.docs.map((doc) => doc.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const doc of slice.docs) {
    expect(doc.id.startsWith("mhb:p:")).toBe(true);
    expect(doc.id).toBe(hiddenBridgeDocId(doc.title, doc.text));
  }
  const docIds = new Set(ids);
  for (const query of slice.queries) {
    const required = query.required ?? [];
    expect(new Set(required).size).toBe(required.length);
    expect(required.length).toBeGreaterThanOrEqual(3);
    for (const id of required) expect(docIds.has(id)).toBe(true);
    for (const id of Object.keys(query.relevance)) expect(docIds.has(id)).toBe(true);
  }
}

describe("frozen extended suite contract", () => {
  test("exports the two new suites in a fixed order", () => {
    expect([...EXTENDED_SUITE_ORDER]).toEqual(["multihop_hidden_bridge", "crossdoc_synthesis"]);
    expect(SYNTHESIS_TYPES).toEqual([
      "comparative",
      "causal_chain",
      "thematic_overview",
      "temporal_evolution",
    ]);
  });

  test("scale quotas match the frozen Wave 28 table", () => {
    expect(EXTENDED_SCALE_QUOTAS).toEqual({
      quick: { multihop_hidden_bridge: 4, crossdoc_synthesis: 4 },
      standard: { multihop_hidden_bridge: 40, crossdoc_synthesis: 40 },
      full: { multihop_hidden_bridge: 80, crossdoc_synthesis: 40 },
    });
    expect(EXTENDED_DOC_BUDGET).toEqual({ quick: 260, standard: 1_400, full: 4_000 });
  });

  test("loadExtendedSuites returns both slices in order", async () => {
    const slices = await loadExtendedSuites("quick", { cacheDir: NO_CACHE, strictCache: false });
    expect(slices.map((slice) => slice.id)).toEqual([...EXTENDED_SUITE_ORDER]);
    for (const slice of slices) {
      expect(hex64(slice.splitHash)).toBe(true);
      expect(slice.queries.length).toBeGreaterThan(0);
      expect(slice.docs.length).toBeGreaterThan(0);
    }
  });
});

describe("determinism", () => {
  test("authored hidden-bridge fallback loads identically twice", async () => {
    const first = await fallbackMultihop();
    const second = await fallbackMultihop();
    expect(second.splitHash).toBe(first.splitHash);
    expect(idSignature(second)).toEqual(idSignature(first));
    expect(first.source).toBe("authored");
  });

  test("crossdoc_synthesis loads identically twice", async () => {
    const first = await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" });
    const second = await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" });
    expect(second.splitHash).toBe(first.splitHash);
    expect(idSignature(second)).toEqual(idSignature(first));
    expect(first.source).toBe("authored");
  });

  test("quick and standard crossdoc slices are stable per scale", async () => {
    const quickA = await loadExtendedSuite("crossdoc_synthesis", { scale: "quick" });
    const quickB = await loadExtendedSuite("crossdoc_synthesis", { scale: "quick" });
    expect(quickA.splitHash).toBe(quickB.splitHash);
    expect(quickA.splitHash).not.toBe((await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" })).splitHash);
  });
});

describe("multihop_hidden_bridge (authored fallback)", () => {
  test("ships both 3-hop and 4-hop hidden-bridge chains", async () => {
    const slice = await fallbackMultihop();
    const depths = slice.queries.map((query) => query.hopDepth);
    expect(depths.filter((depth) => depth === 3).length).toBeGreaterThanOrEqual(4);
    expect(depths.filter((depth) => depth === 4).length).toBeGreaterThanOrEqual(4);
    expect(slice.primaryMetric).toBe("0.5 * AllSupport@5 + 0.5 * nDCG@10");
    expect(slice.docs.length).toBeLessThanOrEqual(DOC_BUDGET.standard);
  });

  test("every query requires at least three supporting documents", async () => {
    const slice = await fallbackMultihop();
    for (const query of slice.queries) {
      expect((query.required ?? []).length).toBeGreaterThanOrEqual(3);
      expect(query.hopDepth).toBe((query.required ?? []).length);
    }
  });

  test("every query has a bridge entity the question never states", async () => {
    const slice = await fallbackMultihop();
    for (const query of slice.queries) {
      const question = query.query.toLowerCase();
      const bridges = query.bridgeEntities ?? [];
      expect(bridges.length).toBeGreaterThan(0);
      expect(bridges.some((bridge) => !question.includes(bridge.toLowerCase()))).toBe(true);
    }
  });

  test("documents, relevance and required ids stay consistent", async () => {
    const slice = await fallbackMultihop();
    const docIds = new Set(slice.docs.map((doc) => doc.id));
    expect(docIds.size).toBe(slice.docs.length);
    for (const doc of slice.docs) {
      expect(doc.title.length).toBeGreaterThan(0);
      expect(doc.text.length).toBeGreaterThan(0);
      expect(["3hop", "4hop"]).toContain(doc.theme ?? "");
      expect(extendedDocumentSourceUri("multihop_hidden_bridge", doc.id)).toBe(
        `evalsuite://multihop_hidden_bridge/${doc.id}`,
      );
    }
    for (const query of slice.queries) {
      expect(Object.keys(query.relevance).length).toBeGreaterThanOrEqual(3);
      for (const id of Object.keys(query.relevance)) expect(docIds.has(id)).toBe(true);
      for (const id of query.required ?? []) expect(docIds.has(id)).toBe(true);
      expect(new Set(query.required ?? []).size).toBe((query.required ?? []).length);
    }
  });

  test("quick scale keeps the 2 / 2 hop split inside the quick doc budget", async () => {
    const slice = await fallbackMultihop("quick");
    expect(slice.queries).toHaveLength(4);
    expect(slice.queries.filter((query) => query.hopDepth === 3)).toHaveLength(2);
    expect(slice.queries.filter((query) => query.hopDepth === 4)).toHaveLength(2);
    expect(slice.docs.length).toBeLessThanOrEqual(DOC_BUDGET.quick);
  });

  test("strictCache throws when the MuSiQue cache is absent", async () => {
    await expect(
      loadExtendedSuite("multihop_hidden_bridge", { scale: "standard", cacheDir: NO_CACHE, strictCache: true }),
    ).rejects.toThrow();
  });
});

describe.skipIf(!hasMusiqueCache)("multihop_hidden_bridge (live MuSiQue cache)", () => {
  const options = { scale: "standard" as const, cacheDir, strictCache: true };

  test("standard scale freezes 24 three-hop and 16 four-hop questions", async () => {
    const slice = await loadExtendedSuite("multihop_hidden_bridge", options);
    expect(slice.source).toBe("cache");
    expect(slice.queries).toHaveLength(40);
    expect(slice.queries.filter((query) => query.hopDepth === 3)).toHaveLength(24);
    expect(slice.queries.filter((query) => query.hopDepth === 4)).toHaveLength(16);
    expect(slice.docs.length).toBeLessThanOrEqual(DOC_BUDGET.standard);
    expect(slice.docs.length).toBeLessThanOrEqual(40 * 20);
    // The 40 rows expand to 794 paragraph occurrences, but 337 of them repeat a
    // byte-identical paragraph from another question, so content-addressing
    // collapses the corpus to 457 unique documents (see the integrity block).
    expect(slice.docs.length).toBe(457);
  });

  test("every cached question is a genuine hidden-bridge chain", async () => {
    const slice = await loadExtendedSuite("multihop_hidden_bridge", options);
    const docIds = new Set(slice.docs.map((doc) => doc.id));
    for (const query of slice.queries) {
      expect(query.id.startsWith("q:mhb:")).toBe(true);
      expect(query.hopDepth === 3 || query.hopDepth === 4).toBe(true);
      expect((query.required ?? []).length).toBeGreaterThanOrEqual(3);
      for (const id of query.required ?? []) {
        expect(docIds.has(id)).toBe(true);
        expect(id.startsWith("mhb:")).toBe(true);
        expect(slice.docs.find((doc) => doc.id === id)?.theme).toContain(`${query.hopDepth}hop`);
      }
      const bridges = query.bridgeEntities ?? [];
      expect(bridges.length).toBeGreaterThan(0);
      const question = query.query.toLowerCase();
      expect(bridges.some((bridge) => !question.includes(bridge.toLowerCase()))).toBe(true);
    }
  });

  test("reloading the same scale is byte-identical", async () => {
    const first = await loadExtendedSuite("multihop_hidden_bridge", options);
    const second = await loadExtendedSuite("multihop_hidden_bridge", options);
    expect(second.splitHash).toBe(first.splitHash);
    expect(idSignature(second)).toEqual(idSignature(first));
  });

  test("quick scale stays inside the quick doc budget", async () => {
    const slice = await loadExtendedSuite("multihop_hidden_bridge", {
      scale: "quick",
      cacheDir,
      strictCache: true,
    });
    expect(slice.queries).toHaveLength(4);
    expect(slice.queries.filter((query) => query.hopDepth === 3)).toHaveLength(2);
    expect(slice.queries.filter((query) => query.hopDepth === 4)).toHaveLength(2);
    expect(slice.docs.length).toBeLessThanOrEqual(DOC_BUDGET.quick);
  });
});

describe("multihop_hidden_bridge content-hash integrity", () => {
  test("authored fallback: every document has unique content and a content-addressed id", async () => {
    const slice = await fallbackMultihop();
    expect(slice.docs.length).toBeGreaterThan(0);
    expectUniqueContent(slice);
  });

  test("authored fallback quick: every document has unique content and a content-addressed id", async () => {
    const slice = await fallbackMultihop("quick");
    expectUniqueContent(slice);
  });

  test.skipIf(!hasMusiqueCache)(
    "live cache standard: 100% unique documents, zero content-hash collisions",
    async () => {
      const slice = await loadExtendedSuite("multihop_hidden_bridge", { scale: "standard", cacheDir, strictCache: true });
      // 794 paragraph occurrences over 40 rows -> 457 byte-distinct documents.
      expect(slice.docs).toHaveLength(457);
      expect(slice.queries).toHaveLength(40);
      expectUniqueContent(slice);
      const contents = new Set(slice.docs.map((doc) => `${doc.title}. ${doc.text}`));
      expect(contents.size).toBe(slice.docs.length);
    },
  );

  test.skipIf(!hasMusiqueCache)("live cache quick: 100% unique documents, zero content-hash collisions", async () => {
    const slice = await loadExtendedSuite("multihop_hidden_bridge", { scale: "quick", cacheDir, strictCache: true });
    expect(slice.queries).toHaveLength(4);
    expectUniqueContent(slice);
  });
});

describe("crossdoc_synthesis corpus", () => {
  test("eight domains with nine facets and three paraphrase distractors each", () => {
    expect(CROSSDOC_DOMAINS).toHaveLength(8);
    const domainKeys = new Set<string>();
    for (const domain of CROSSDOC_DOMAINS) {
      expect(domainKeys.has(domain.key)).toBe(false);
      domainKeys.add(domain.key);
      expect(domain.facets).toHaveLength(9);
      expect(domain.distractors).toHaveLength(3);
      expect(domain.entities.length).toBeGreaterThan(1);
      const facetKeys = new Set(domain.facets.map((facet) => facet.facet));
      expect(facetKeys.size).toBe(domain.facets.length);
      for (const distractor of domain.distractors) {
        expect(facetKeys.has(distractor.facet)).toBe(true);
      }
      expect(domain.queries).toHaveLength(5);
    }
  });

  test("standard scale freezes 40 queries and 96 documents", async () => {
    const slice = await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" });
    expect(slice.queries).toHaveLength(40);
    expect(slice.docs).toHaveLength(96);
    expect(slice.primaryMetric).toBe("mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8)");
    expect(new Set(slice.docs.map((doc) => doc.id)).size).toBe(96);
    expect(new Set(slice.queries.map((query) => query.id)).size).toBe(40);
  });

  test("all four synthesis families appear evenly at standard", async () => {
    const slice = await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" });
    for (const type of SYNTHESIS_TYPES) {
      expect(slice.queries.filter((query) => query.synthesisType === type)).toHaveLength(10);
    }
  });

  test("quick scale keeps one query per family and its whole domain", async () => {
    const slice = await loadExtendedSuite("crossdoc_synthesis", { scale: "quick" });
    expect(slice.queries).toHaveLength(4);
    for (const type of SYNTHESIS_TYPES) {
      expect(slice.queries.filter((query) => query.synthesisType === type)).toHaveLength(1);
    }
    const domains = new Set(slice.docs.map((doc) => doc.theme?.split("/")[0] ?? ""));
    expect(domains.size).toBe(4);
    expect(slice.docs).toHaveLength(48);
  });

  test("every query needs three to five complementary documents across distinct themes", async () => {
    const slice = await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" });
    const docIds = new Set(slice.docs.map((doc) => doc.id));
    const themeByDoc = new Map(slice.docs.map((doc) => [doc.id, doc.theme ?? ""]));
    for (const query of slice.queries) {
      const required = query.required ?? [];
      const themes = query.themes ?? [];
      expect(required.length).toBeGreaterThanOrEqual(3);
      expect(required.length).toBeLessThanOrEqual(5);
      expect(themes.length).toBeGreaterThanOrEqual(3);
      expect(themes.length).toBe(required.length);
      expect((query.facets ?? []).length).toBe(required.length);
      const requiredThemes = required.map((id) => {
        expect(docIds.has(id)).toBe(true);
        return themeByDoc.get(id) ?? "";
      });
      // Complementary, not redundant: one document per distinct theme.
      expect(new Set(requiredThemes).size).toBe(required.length);
      expect([...new Set(requiredThemes)].sort()).toEqual([...new Set(themes)].sort());
      for (const id of Object.keys(query.relevance)) expect(docIds.has(id)).toBe(true);
    }
  });

  test("documents carry evalsuite://crossdoc_synthesis URIs and clean prose", async () => {
    const slice = await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" });
    const texts: string[] = [];
    for (const doc of slice.docs) {
      const uri = extendedDocumentSourceUri("crossdoc_synthesis", doc.id);
      expect(uri).toBe(`evalsuite://crossdoc_synthesis/${doc.id}`);
      expect(uri.startsWith("evalsuite://crossdoc_synthesis/cd:")).toBe(true);
      expect(doc.title.length).toBeGreaterThan(0);
      expect(doc.theme).toContain("/");
      texts.push(doc.title, doc.text, doc.id);
    }
    for (const query of slice.queries) texts.push(query.query, query.id);
    const joined = texts.join("\n");
    expect(findLeaks(joined)).toEqual([]);
    expect(joined).not.toContain("CORTEX_");
    expect(joined).not.toContain("http");
    expect(joined).not.toContain("localhost");
  });

  test("the authored hidden-bridge fallback prose is also leak-free", async () => {
    const slice = await fallbackMultihop();
    const joined = [
      ...slice.docs.flatMap((doc) => [doc.title, doc.text]),
      ...slice.queries.map((query) => query.query),
      slice.label,
      slice.description,
    ].join("\n");
    expect(findLeaks(joined)).toEqual([]);
  });
});

describe("scoring math", () => {
  test("a perfect hidden-bridge ranking scores 1.0 on every component", async () => {
    const slice = await fallbackMultihop();
    const outcomes = slice.queries.map((query) => ({
      id: query.id,
      ranked: [...(query.required ?? []), ...slice.docs.map((doc) => doc.id)],
    }));
    const scored = scoreMultihopHiddenBridge(slice, outcomes);
    expect(scored.score).toBe(1);
    expect(scored.metrics.allSupport5).toBe(1);
    expect(scored.metrics.ndcg10).toBe(1);
    expect(scored.metrics.supportRecall5).toBe(1);
    const breakdownTotal = Object.values(scored.byHopDepth).reduce((sum, row) => sum + row.queries, 0);
    expect(breakdownTotal).toBe(slice.queries.length);
  });

  test("dropping one support destroys AllSupport@5 for that query only", async () => {
    const slice = await fallbackMultihop();
    const broken = slice.queries[0];
    const outcomes = slice.queries.map((query) => {
      const required = [...(query.required ?? [])];
      const ranked =
        query.id === broken?.id ? required.slice(1) : [...required, ...slice.docs.map((doc) => doc.id)];
      return { id: query.id, ranked };
    });
    const scored = scoreMultihopHiddenBridge(slice, outcomes);
    expect(scored.score).toBeLessThan(1);
    expect(scored.metrics.allSupport5).toBeLessThan(1);
    expect(scored.metrics.allSupport5).toBeGreaterThan(0);
    const failedDepth = `${broken?.hopDepth ?? 0}hop`;
    expect(scored.byHopDepth[failedDepth]?.allSupport5).toBeLessThan(1);
  });

  test("ranking distractors first lowers nDCG@10 without touching recall", async () => {
    const slice = await fallbackMultihop();
    const query = slice.queries[0];
    if (!query) throw new Error("expected at least one query");
    const required = [...(query.required ?? [])];
    const distractors = slice.docs
      .map((doc) => doc.id)
      .filter((id) => !required.includes(id))
      .slice(0, 6);
    const outcomes = [{ id: query.id, ranked: [...distractors, ...required] }];
    const scored = scoreMultihopHiddenBridge(slice, outcomes);
    expect(scored.metrics.supportRecall5).toBe(0);
    expect(scored.metrics.ndcg10).toBeLessThan(1);
    expect(scored.metrics.allSupport5).toBe(0);
    expect(scored.score).toBeGreaterThan(0);
    expect(scored.score).toBeLessThan(1);
  });

  test("a perfect cross-document synthesis ranking scores 1.0", async () => {
    const slice = await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" });
    const outcomes = slice.queries.map((query) => ({ id: query.id, ranked: [...(query.required ?? [])] }));
    const scored = scoreCrossdocSynthesis(slice, outcomes);
    expect(scored.score).toBe(1);
    expect(scored.metrics.themeCoverage8).toBe(1);
    expect(scored.metrics.evidenceRecall8).toBe(1);
    expect(scored.metrics.nonRedundancy8).toBe(1);
    expect(scored.metrics.redundancy8).toBe(0);
    const breakdownTotal = Object.values(scored.bySynthesisType).reduce((sum, row) => sum + row.queries, 0);
    expect(breakdownTotal).toBe(40);
    for (const type of SYNTHESIS_TYPES) {
      expect(scored.bySynthesisType[type].queries).toBe(10);
      expect(scored.bySynthesisType[type].score).toBe(1);
    }
  });

  test("a top-8 of paraphrase duplicates loses non-redundancy and theme coverage", async () => {
    const docs = Array.from({ length: 8 }, (_, index) => ({
      id: `d${index + 1}`,
      title: `duplicate ${index + 1}`,
      text: "restates one facet",
      theme: "dom/facet-a",
    }));
    const slice: ExtendedSuiteSlice = {
      id: "crossdoc_synthesis",
      label: "synthetic",
      description: "synthetic",
      primaryMetric: "mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8)",
      docs: [...docs, { id: "d9", title: "other facet", text: "distinct facet", theme: "dom/facet-b" }],
      queries: [
        {
          id: "q:test:redundant",
          query: "compare facet a and facet b",
          relevance: { d1: 2, d9: 2 },
          required: ["d1", "d9"],
          themes: ["dom/facet-a", "dom/facet-b"],
          synthesisType: "comparative",
        },
      ],
      source: "authored",
      splitHash: "synthetic",
      notes: [],
    };
    const scored = scoreCrossdocSynthesis(slice, [
      { id: "q:test:redundant", ranked: docs.map((doc) => doc.id) },
    ]);
    expect(scored.metrics.redundancy8).toBe(0.875);
    expect(scored.metrics.nonRedundancy8).toBe(0.125);
    expect(scored.metrics.themeCoverage8).toBe(0.5);
    expect(scored.metrics.evidenceRecall8).toBe(0.5);
    expect(scored.score).toBe(0.375);
    expect(scored.bySynthesisType.comparative.nonRedundancy8).toBe(0.125);
  });

  test("redundancyAt8 and themeCoverageAt8 follow the documented formulas", () => {
    const distinct = new Map(Array.from({ length: 8 }, (_, index) => [`d${index}`, `theme-${index}`]));
    expect(redundancyAt8(["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"], distinct)).toBe(0);
    const same = new Map(Array.from({ length: 8 }, (_, index) => [`d${index}`, "theme-0"]));
    expect(redundancyAt8(["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d7"], same)).toBe(0.875);
    expect(redundancyAt8([], same)).toBe(0);
    expect(redundancyAt8(["d0"], same)).toBe(0);
    expect(redundancyAt8(["d0", "unknown"], distinct)).toBe(0);
    expect(themeCoverageAt8(["d0", "d1"], ["theme-0", "theme-1"], distinct)).toBe(1);
    expect(themeCoverageAt8(["d0"], ["theme-0", "theme-1"], distinct)).toBe(0.5);
    expect(themeCoverageAt8([], ["theme-0"], distinct)).toBe(0);
  });

  test("per-hop-depth and per-synthesis-type breakdowns stay inside [0, 1]", async () => {
    const multihop = await fallbackMultihop();
    const multihopScored = scoreMultihopHiddenBridge(
      multihop,
      multihop.queries.map((query) => ({ id: query.id, ranked: [...(query.required ?? [])].reverse() })),
    );
    for (const row of Object.values(multihopScored.byHopDepth)) {
      expect(row.score).toBeGreaterThanOrEqual(0);
      expect(row.score).toBeLessThanOrEqual(1);
      expect(row.queries).toBeGreaterThan(0);
    }
    expect(Object.keys(multihopScored.byHopDepth).sort()).toEqual(["3hop", "4hop"]);

    const crossdoc = await loadExtendedSuite("crossdoc_synthesis", { scale: "standard" });
    const crossdocScored = scoreCrossdocSynthesis(
      crossdoc,
      crossdoc.queries.map((query) => ({
        id: query.id,
        ranked: crossdoc.docs
          .filter((doc) => (query.themes ?? []).includes(doc.theme ?? ""))
          .map((doc) => doc.id)
          .slice(0, 8),
      })),
    );
    expect(crossdocScored.score).toBeGreaterThan(0);
    expect(crossdocScored.score).toBeLessThan(1);
    for (const type of SYNTHESIS_TYPES as readonly SynthesisType[]) {
      const row = crossdocScored.bySynthesisType[type];
      expect(row.score).toBeGreaterThanOrEqual(0);
      expect(row.score).toBeLessThanOrEqual(1);
    }
  });
});
