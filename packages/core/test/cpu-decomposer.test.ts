/**
 * Zero-LLM deterministic grammatical query decomposition.
 *
 * Pins the pure decomposer contract (comparisons, conjunctive multi-aspect,
 * nested relative clauses, coordinate clauses, guards, <=3 bound, speed) and
 * its engine wiring (zero writes on read, deterministic repeated recall,
 * rebuild invariance, and both facets/supports surviving in the fused result).
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  decomposeQueryDeterministic,
  generateKeypair,
  type PrincipalKeypair,
  type RecallResponse,
} from "../src/index.ts";

const NOW = 1_800_000_000_000;
const FTS_ONLY = { embedderId: "test:fts-only" };

const engines: CortexEngine[] = [];
afterEach(() => {
  while (engines.length > 0) engines.pop()?.close();
});

function setup(scopeId: string) {
  const engine = new CortexEngine({ now: () => NOW });
  engines.push(engine);
  const human = generateKeypair("human:cpu-decomposer", "human");
  engine.registerPrincipal(human);
  const scope = engine.createScope({ id: scopeId, name: "cpu decomposer", kind: "team" }, human);
  return { engine, human, scopeId: scope.id };
}

async function record(
  harness: ReturnType<typeof setup>,
  evidenceId: string,
  content: string,
): Promise<void> {
  await harness.engine.recordEvidence(
    {
      scopeId: harness.scopeId,
      evidenceId,
      content,
      sourceUri: `doc://cpu-decomposer/${evidenceId}`,
      sourceClass: "test",
      cryptoShred: false,
    },
    harness.human,
  );
}

describe("decomposeQueryDeterministic — comparative forms", () => {
  test("Compare X and Y / difference between / vs all split into distinct arms", () => {
    const compare = decomposeQueryDeterministic("Compare Tokyo and Osaka");
    expect(compare.kind).toBe("comparison");
    expect(compare.subQueries).toEqual(["tokyo", "osaka"]);

    const capitals = decomposeQueryDeterministic("Compare X and Y");
    expect(capitals.subQueries).toEqual(["x", "y"]);

    const difference = decomposeQueryDeterministic("difference between Tokyo and Osaka");
    expect(difference.kind).toBe("comparison");
    expect(difference.subQueries.length).toBe(2);
    expect(difference.subQueries[0]).toContain("tokyo");
    expect(difference.subQueries[1]).toContain("osaka");
    expect(difference.subQueries[0]).not.toContain("osaka");

    const versus = decomposeQueryDeterministic("Tokyo vs Osaka");
    expect(versus.kind).toBe("comparison");
    expect(versus.subQueries).toEqual(["tokyo", "osaka"]);

    const placeholderVs = decomposeQueryDeterministic("X vs Y");
    expect(placeholderVs.kind).toBe("comparison");
    expect(placeholderVs.subQueries).toEqual(["x", "y"]);
  });

  test("compare with and comma lists keep the shared attribute on every arm", () => {
    const compareWith = decomposeQueryDeterministic(
      "How does the managed wetland compare with the raised levee as surge protection?",
    );
    expect(compareWith.kind).toBe("comparison");
    expect(compareWith.subQueries.length).toBe(2);
    expect(compareWith.subQueries[0]).toContain("managed wetland");
    expect(compareWith.subQueries[0]).toContain("surge protection");
    expect(compareWith.subQueries[1]).toContain("raised levee");
    expect(compareWith.subQueries[1]).toContain("surge protection");

    const list = decomposeQueryDeterministic(
      "How do the depot propellant load, the radiator duty and the ground-station handover compare with the fairing limit?",
    );
    expect(list.kind).toBe("comparison");
    expect(list.subQueries.length).toBe(3);
    for (const facet of ["propellant", "radiator", "handover"]) {
      expect(list.subQueries.some((query) => query.includes(facet))).toBe(true);
    }
    for (const query of list.subQueries) expect(query).toContain("fairing");
  });
});

describe("decomposeQueryDeterministic — conjunctive & coordinate questions", () => {
  test("What are the X and Y for Z pairs each facet with the shared anchor", () => {
    const determinism = decomposeQueryDeterministic("What are the X and Y for Z?");
    expect(determinism.kind).toBe("comparison");
    expect(determinism.subQueries).toEqual(["x z", "y z"]);

    const facets = decomposeQueryDeterministic("What are the population and area of Tokyo?");
    expect(facets.kind).toBe("comparison");
    expect(facets.subQueries.length).toBe(2);
    expect(facets.subQueries[0]).toContain("population");
    expect(facets.subQueries[0]).toContain("tokyo");
    expect(facets.subQueries[1]).toContain("area");
    expect(facets.subQueries[1]).toContain("tokyo");
  });

  test("three-item comma lists and imperative summaries stay bounded at <=3 sub-queries", () => {
    const summary = decomposeQueryDeterministic(
      "Summarise how Helios Fab 7 prepared its shell, water chemistry and technicians for Node-3 production.",
    );
    expect(summary.kind).toBe("comparison");
    expect(summary.subQueries.length).toBe(3);
    for (const facet of ["shell", "water chemistry", "technicians"]) {
      expect(summary.subQueries.some((query) => query.includes(facet))).toBe(true);
    }
    for (const query of summary.subQueries) {
      expect(query).toContain("helios");
      expect(query).toContain("node-3");
    }
  });

  test("coordinate wh-clauses split into one micro-query per clause", () => {
    const coordinate = decomposeQueryDeterministic(
      "Where does the money come from and how is spending controlled?",
    );
    expect(coordinate.kind).toBe("comparison");
    expect(coordinate.subQueries.length).toBe(2);
    expect(coordinate.subQueries[0]).toContain("money");
    expect(coordinate.subQueries[1]).toContain("spending");
  });
});

describe("decomposeQueryDeterministic — nested relative chains", () => {
  test("relative that/where chains emit the inner anchor clause first", () => {
    const company = decomposeQueryDeterministic("Who founded the company that acquired Zeta?");
    expect(company.kind).toBe("nested_multihop");
    expect(company.subQueries[0]).toContain("zeta");
    expect(company.subQueries.some((query) => query.includes("founded"))).toBe(true);

    const university = decomposeQueryDeterministic(
      "Where does the university that Mohamed Abu Hamed attended rank according to the QS World University Rankings?",
    );
    expect(university.kind).toBe("nested_multihop");
    expect(university.subQueries[0]).toContain("mohamed");
    expect(university.subQueries[0]).toContain("attended");

    const refugee = decomposeQueryDeterministic(
      "How many refugees emigrated to the country that Clara Peeters is a citizen of?",
    );
    expect(refugee.kind).toBe("nested_multihop");
    expect(refugee.subQueries.some((query) => query.includes("clara peeters"))).toBe(true);
    expect(refugee.subQueries.some((query) => query.includes("refugees"))).toBe(true);
  });
});

describe("decomposeQueryDeterministic — guards, bound and speed", () => {
  test("declarative claims, single-hop and first-person questions stay simple", () => {
    expect(
      decomposeQueryDeterministic("Activation of PPM1D suppresses p53 function.").kind,
    ).toBe("simple");
    expect(
      decomposeQueryDeterministic("Which film was directed by Robert Zemeckis?").kind,
    ).toBe("simple");
    expect(
      decomposeQueryDeterministic("What did I tell my doctor about my knee in May?").kind,
    ).toBe("simple");
    expect(
      decomposeQueryDeterministic("What disagreement arose about who owns the artwork?").kind,
    ).toBe("simple");
  });

  test("every result is deterministic, deduplicated and capped at 3 sub-queries", () => {
    const queries = [
      "Compare Tokyo and Osaka",
      "What are the population and area of Tokyo?",
      "Summarise how Helios Fab 7 prepared its shell, water chemistry and technicians for Node-3 production.",
      "Who founded the company that acquired Zeta?",
      "How do the depot propellant load, the radiator duty and the ground-station handover compare with the fairing limit?",
    ];
    for (const query of queries) {
      const first = decomposeQueryDeterministic(query);
      const second = decomposeQueryDeterministic(query);
      expect(second).toEqual(first);
      expect(first.subQueries.length).toBeLessThanOrEqual(3);
      const lowered = first.subQueries.map((value) => value.toLowerCase());
      expect(new Set(lowered).size).toBe(lowered.length);
    }
  });

  test("pure decomposition stays under 1 ms per call on average", () => {
    const queries = [
      "Compare Tokyo and Osaka",
      "What is the difference between alpha and beta?",
      "Tokyo vs Osaka",
      "What are the population and area of Tokyo?",
      "Which conflicts and disputes surround the museum?",
      "Summarise how Helios Fab 7 prepared its shell, water chemistry and technicians for Node-3 production.",
      "Who founded the company that acquired Zeta?",
      "Where does the university that Mohamed Abu Hamed attended rank according to the QS World University Rankings?",
      "How many refugees emigrated to the country that Clara Peeters is a citizen of?",
      "Where does the money come from and how is spending controlled?",
      "Activation of PPM1D suppresses p53 function.",
      "What did I tell my doctor about my knee in May?",
    ];
    for (const query of queries) decomposeQueryDeterministic(query);
    const iterations = 100;
    const started = performance.now();
    for (let round = 0; round < iterations; round += 1) {
      for (const query of queries) decomposeQueryDeterministic(query);
    }
    const averageMs = (performance.now() - started) / (iterations * queries.length);
    expect(averageMs).toBeLessThan(1);
  });
});

describe("deterministic decomposition engine wiring", () => {
  test("conjunctive recall keeps both facets, writes nothing on read and survives rebuild", async () => {
    const harness = setup("scope:cpu-decomposer-facets");
    await record(harness, "ev-pop", "Tokyo population reaches 14 million residents in the metropolitan area.");
    await record(harness, "ev-area", "Tokyo covers an area of 2,194 square kilometers.");
    await record(harness, "ev-drift", "Routine cafeteria notice about parking permits.");
    await record(harness, "ev-drift-2", "Quarterly scheduling note for bridge painting.");
    const query = "What are the population and area of Tokyo?";
    const auditBefore = harness.engine.listAuditEntries(harness.scopeId).length;
    const statsBefore = JSON.stringify(harness.engine.scopeStats());
    const first = await harness.engine.recall({
      scopeId: harness.scopeId,
      query,
      k: 4,
      maxTokens: 4096,
      ...FTS_ONLY,
    });
    const second = await harness.engine.recall({
      scopeId: harness.scopeId,
      query,
      k: 4,
      maxTokens: 4096,
      ...FTS_ONLY,
    });
    expect(first.status).toBe("ok");
    const ids = first.items.map((item) => item.id);
    expect(ids).toContain("ev-pop");
    expect(ids).toContain("ev-area");
    expect(second.items.map((item) => item.id)).toEqual(ids);
    expect(harness.engine.listAuditEntries(harness.scopeId).length).toBe(auditBefore);
    expect(JSON.stringify(harness.engine.scopeStats())).toBe(statsBefore);

    await harness.engine.rebuildFromEvidence(harness.scopeId, harness.human);
    const rebuilt = await harness.engine.recall({
      scopeId: harness.scopeId,
      query,
      k: 4,
      maxTokens: 4096,
      ...FTS_ONLY,
    });
    expect(rebuilt.items.map((item) => item.id)).toEqual(ids);
  });

  test("nested relative recall surfaces both the anchor and outer-support passage", async () => {
    const harness = setup("scope:cpu-decomposer-relative");
    await record(harness, "ev-anchor", "Mohamed Abu Hamed attended Al-Noor University.");
    await record(harness, "ev-outer", "Al-Noor University ranks 401 according to the QS World University Rankings.");
    await record(harness, "ev-drift", "Routine cafeteria notice about parking permits.");
    const response: RecallResponse = await harness.engine.recall({
      scopeId: harness.scopeId,
      query:
        "Where does the university that Mohamed Abu Hamed attended rank according to the QS World University Rankings?",
      k: 4,
      maxTokens: 4096,
      ...FTS_ONLY,
    });
    expect(response.status).toBe("ok");
    const ids = response.items.map((item) => item.id);
    expect(ids).toContain("ev-anchor");
    expect(ids).toContain("ev-outer");
  });
});
