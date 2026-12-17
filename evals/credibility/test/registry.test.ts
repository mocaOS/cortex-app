import { describe, expect, test } from "bun:test";

import {
  BENCHMARK_ACCESS_STATUSES,
  BENCHMARK_CATEGORIES,
  BENCHMARK_ORIGINS,
  BENCHMARK_PRIORITIES,
  BENCHMARK_REGISTRY,
  REQUIRED_BENCHMARK_IDS,
  getBenchmarkEntry,
  listByOrigin,
  partitionExternalAndAuthored,
  renderRegistryMarkdownTable,
  validateRegistryIntegrity,
  type BenchmarkDatasetEntry,
} from "../src/registry.ts";

function requireEntry(id: string): BenchmarkDatasetEntry {
  const entry = getBenchmarkEntry(id);
  if (entry === undefined) throw new Error(`missing registry entry: ${id}`);
  return entry;
}

function idsOf(entries: readonly BenchmarkDatasetEntry[]): string[] {
  return entries.map((entry) => entry.id);
}

describe("benchmark registry integrity", () => {
  test("passes full integrity validation and contains every required id", () => {
    const result = validateRegistryIntegrity();
    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);

    const ids = BENCHMARK_REGISTRY.map((entry) => entry.id);
    expect(ids).toHaveLength(REQUIRED_BENCHMARK_IDS.length);
    expect(ids).toHaveLength(34);
    for (const required of REQUIRED_BENCHMARK_IDS) {
      expect(ids).toContain(required);
    }
  });

  test("has unique ids and covers every origin, category and priority", () => {
    const ids = BENCHMARK_REGISTRY.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);

    expect(new Set(BENCHMARK_REGISTRY.map((entry) => entry.origin))).toEqual(
      new Set(BENCHMARK_ORIGINS),
    );
    expect(new Set(BENCHMARK_REGISTRY.map((entry) => entry.category))).toEqual(
      new Set(BENCHMARK_CATEGORIES),
    );
    expect(new Set(BENCHMARK_REGISTRY.map((entry) => entry.priority))).toEqual(
      new Set(BENCHMARK_PRIORITIES),
    );
    for (const entry of BENCHMARK_REGISTRY) {
      expect(BENCHMARK_ACCESS_STATUSES).toContain(entry.accessStatus);
      expect(entry.separationRequired).toBe(true);
    }
  });

  test("existing seven tier-ladder suites are present and explicitly tagged", () => {
    const ladderSuites: Array<[string, "external" | "cortex_authored"]> = [
      ["musique_2wiki", "external"],
      ["beir_scifact", "external"],
      ["longmemeval", "external"],
      ["crosslingual_semantic", "cortex_authored"],
      ["graphrag_governance", "cortex_authored"],
      ["multihop_hidden_bridge", "cortex_authored"],
      ["crossdoc_synthesis", "cortex_authored"],
    ];
    for (const [id, origin] of ladderSuites) {
      const entry = requireEntry(id);
      expect(entry.origin).toBe(origin);
      expect(entry.priority).toBe("p0_core");
      expect(entry.accessStatus).toBe("completed");
    }

    for (const id of ["musique_2wiki", "beir_scifact", "longmemeval"]) {
      const entry = requireEntry(id);
      const caveatText = entry.caveats.join(" ");
      expect(caveatText.toLowerCase()).toContain("slice");
      expect(caveatText.toLowerCase()).toContain("external");
    }
  });

  test("detects duplicate ids, missing required ids and invalid separation flags", () => {
    const duplicate = validateRegistryIntegrity([
      ...BENCHMARK_REGISTRY,
      requireEntry("beir_scifact_full"),
    ]);
    expect(duplicate.valid).toBe(false);
    expect(duplicate.issues.some((issue) => issue.includes("duplicate benchmark id"))).toBe(true);

    const omitted = validateRegistryIntegrity(
      BENCHMARK_REGISTRY.filter((entry) => entry.id !== "beir_scifact_full"),
    );
    expect(omitted.valid).toBe(false);
    expect(
      omitted.issues.some((issue) => issue.includes("missing required benchmark id: beir_scifact_full")),
    ).toBe(true);

    const empty = validateRegistryIntegrity([]);
    expect(empty.valid).toBe(false);
    for (const required of REQUIRED_BENCHMARK_IDS) {
      expect(empty.issues.some((issue) => issue.includes(`missing required benchmark id: ${required}`))).toBe(
        true,
      );
    }

    const badSeparation: BenchmarkDatasetEntry = {
      ...requireEntry("beir_scifact_full"),
      id: "synthetic_separation_false",
      separationRequired: false,
    };
    const separationResult = validateRegistryIntegrity([badSeparation]);
    expect(
      separationResult.issues.some(
        (issue) => issue.includes("synthetic_separation_false") && issue.includes("separationRequired"),
      ),
    ).toBe(true);
  });

  test("requires non-empty caveats for non-commercial and restricted entries", () => {
    const base = requireEntry("locomo_public");
    const nonCommercialNoCaveats: BenchmarkDatasetEntry = {
      ...base,
      id: "synthetic_noncommercial",
      nonCommercial: true,
      caveats: [],
    };
    const nonCommercialResult = validateRegistryIntegrity([nonCommercialNoCaveats]);
    expect(nonCommercialResult.valid).toBe(false);
    expect(
      nonCommercialResult.issues.some(
        (issue) => issue.includes("synthetic_noncommercial") && issue.includes("caveat"),
      ),
    ).toBe(true);

    const restrictedNoCaveats: BenchmarkDatasetEntry = {
      ...requireEntry("beir_licensed_4"),
      id: "synthetic_restricted",
      accessStatus: "access_restricted",
      caveats: [],
    };
    const restrictedResult = validateRegistryIntegrity([restrictedNoCaveats]);
    expect(restrictedResult.valid).toBe(false);
    expect(
      restrictedResult.issues.some(
        (issue) => issue.includes("synthetic_restricted") && issue.includes("caveat"),
      ),
    ).toBe(true);

    const badCounts: BenchmarkDatasetEntry = {
      ...requireEntry("beir_scifact_full"),
      id: "synthetic_counts",
      officialQueries: -1,
      officialDocs: 1.5,
    };
    const countResult = validateRegistryIntegrity([badCounts]);
    expect(countResult.valid).toBe(false);
    expect(
      countResult.issues.some(
        (issue) => issue.includes("synthetic_counts") && issue.includes("officialQueries"),
      ),
    ).toBe(true);
    expect(
      countResult.issues.some(
        (issue) => issue.includes("synthetic_counts") && issue.includes("officialDocs"),
      ),
    ).toBe(true);
  });
});

describe("external vs cortex-authored separation", () => {
  test("listByOrigin returns only the requested origin in registry order", () => {
    const external = listByOrigin("external");
    const authored = listByOrigin("cortex_authored");
    expect(idsOf(external)).toEqual(idsOf(BENCHMARK_REGISTRY.filter((entry) => entry.origin === "external")));
    expect(idsOf(authored)).toEqual(
      idsOf(BENCHMARK_REGISTRY.filter((entry) => entry.origin === "cortex_authored")),
    );
    expect(external.every((entry) => entry.origin === "external")).toBe(true);
    expect(authored.every((entry) => entry.origin === "cortex_authored")).toBe(true);
    expect(external).toHaveLength(27);
    expect(authored).toHaveLength(7);
    expect(external.length + authored.length).toBe(BENCHMARK_REGISTRY.length);

    const overlap = idsOf(external).filter((id) => idsOf(authored).includes(id));
    expect(overlap).toEqual([]);
  });

  test("partitionExternalAndAuthored never loses ids and reports unknowns", () => {
    const allIds = BENCHMARK_REGISTRY.map((entry) => entry.id);
    const partition = partitionExternalAndAuthored(allIds);
    expect(partition.external).toHaveLength(27);
    expect(partition.authored).toHaveLength(7);
    expect(partition.unknown).toEqual([]);
    expect(partition.external.every((entry) => entry.origin === "external")).toBe(true);
    expect(partition.authored.every((entry) => entry.origin === "cortex_authored")).toBe(true);

    const mixed = partitionExternalAndAuthored([
      "abstention_bench",
      "beir_scifact_full",
      "not_a_real_benchmark",
    ]);
    expect(idsOf(mixed.authored)).toEqual(["abstention_bench"]);
    expect(idsOf(mixed.external)).toEqual(["beir_scifact_full"]);
    expect(mixed.unknown).toEqual(["not_a_real_benchmark"]);
  });

  test("getBenchmarkEntry resolves known ids and rejects unknown ids", () => {
    expect(requireEntry("beir_scifact_full").id).toBe("beir_scifact_full");
    expect(requireEntry("abstention_bench").origin).toBe("cortex_authored");
    expect(getBenchmarkEntry("does_not_exist")).toBeUndefined();
  });
});

describe("registry content — priority, license and caveat completeness", () => {
  test("priority buckets partition the inventory exactly", () => {
    const p0 = BENCHMARK_REGISTRY.filter((entry) => entry.priority === "p0_core");
    const p1 = BENCHMARK_REGISTRY.filter((entry) => entry.priority === "p1_external_first");
    const p2 = BENCHMARK_REGISTRY.filter((entry) => entry.priority === "p2_external_full");
    const deferred = BENCHMARK_REGISTRY.filter((entry) => entry.priority === "deferred");

    expect(p0).toHaveLength(10);
    expect(p1).toHaveLength(5);
    expect(p2).toHaveLength(17);
    expect(deferred).toHaveLength(2);
    expect(p0.length + p1.length + p2.length + deferred.length).toBe(BENCHMARK_REGISTRY.length);

    expect(idsOf(p1).sort()).toEqual(
      ["alce_full", "beir_scifact_full", "bright_full", "longmemeval_s_full", "multihop_rag_full"].sort(),
    );
    expect(idsOf(p2).sort()).toEqual(
      [
        "beir_licensed_4",
        "beir_public_14",
        "bipia",
        "clasheval",
        "crag_public_test",
        "graphrag_bench",
        "kilt_full",
        "locomo_public",
        "longmemeval_m_full",
        "mteb_retrieval",
        "mquake_cf3k_v2",
        "poisonedrag",
        "ragbench_trace",
        "rgb_full",
        "stark_full",
        "timeqa_full",
        "trec_2024_rag_support",
      ].sort(),
    );
    expect(idsOf(deferred).sort()).toEqual(["complexwebquestions", "webqsp"]);
    for (const entry of deferred) {
      expect(entry.accessStatus).toBe("deferred");
      expect(entry.caveats.join(" ").toLowerCase()).toContain("kgqa");
    }

    for (const id of ["ops_scale_bench", "abstention_bench", "conformance_41"]) {
      const entry = requireEntry(id);
      expect(entry.origin).toBe("cortex_authored");
      expect(entry.priority).toBe("p0_core");
    }
  });

  test("every entry carries a non-empty license, caveats and upstream provenance", () => {
    for (const entry of BENCHMARK_REGISTRY) {
      expect(entry.license.trim().length).toBeGreaterThan(0);
      expect(entry.caveats.length).toBeGreaterThan(0);
      for (const caveat of entry.caveats) expect(caveat.trim().length).toBeGreaterThan(0);
      expect(entry.secondaryMetrics.length).toBeGreaterThan(0);
      if (entry.origin === "external") expect(entry.upstreamUrl).toMatch(/^https?:\/\//u);
      else expect(entry.upstreamUrl.startsWith("cortex://")).toBe(true);

      const requiresCaveat =
        entry.nonCommercial === true ||
        entry.accessStatus === "access_restricted" ||
        entry.accessStatus === "license_review" ||
        entry.accessStatus === "deferred";
      if (requiresCaveat) expect(entry.caveats.length).toBeGreaterThan(0);
    }
  });

  test("non-commercial and access-restricted licenses are recorded accurately", () => {
    const crag = requireEntry("crag_public_test");
    expect(crag.license).toContain("CC BY-NC 4.0");
    expect(crag.nonCommercial).toBe(true);
    expect(crag.officialQueries).toBe(1335);
    expect(crag.caveats.join(" ")).toContain("4,409");
    expect(crag.caveats.join(" ")).toContain("false_premise");
    expect(crag.caveats.join(" ").toLowerCase()).toContain("no official 'ambiguity' question type");
    expect(crag.caveats.join(" ")).toContain("eight question types");

    const rgb = requireEntry("rgb_full");
    expect(rgb.license).toContain("CC BY-NC-SA 4.0");
    expect(rgb.nonCommercial).toBe(true);
    const rgbText = rgb.caveats.join(" ").toLowerCase();
    expect(rgbText).toContain("noise");
    expect(rgbText).toContain("negative rejection");
    expect(rgbText).toContain("information integration");
    expect(rgbText).toContain("counterfactual");

    const locomo = requireEntry("locomo_public");
    expect(locomo.license).toContain("CC BY-NC 4.0");
    expect(locomo.nonCommercial).toBe(true);
    expect(locomo.officialDocs).toBe(10);
    expect(locomo.caveats.join(" ").toLowerCase()).toContain("cluster-aware bootstrap");
    expect(locomo.caveats.join(" ")).toContain("10 conversations");

    const licensed = requireEntry("beir_licensed_4");
    expect(licensed.accessStatus).toBe("access_restricted");
    expect(licensed.caveats.join(" ")).toContain("BioASQ");
    expect(licensed.caveats.join(" ")).toContain("Signal-1M");
    expect(licensed.caveats.join(" ")).toContain("TREC-NEWS");
    expect(licensed.caveats.join(" ")).toContain("Robust04");
  });

  test("priority-1 full-protocol counts and caveats are present", () => {
    const scifact = requireEntry("beir_scifact_full");
    expect(scifact.officialQueries).toBe(300);
    expect(scifact.officialDocs).toBe(5183);
    expect(scifact.priority).toBe("p1_external_first");
    expect(scifact.primaryMetric).toContain("ndcg_cut.10");

    const longmemeval = requireEntry("longmemeval_s_full");
    expect(longmemeval.officialQueries).toBe(500);
    expect(longmemeval.caveats.join(" ")).toContain("470");
    expect(longmemeval.caveats.join(" ")).toContain("30 '_abs'");

    const multihop = requireEntry("multihop_rag_full");
    expect(multihop.officialQueries).toBe(2556);
    expect(multihop.officialDocs).toBe(609);
    const multihopCaveats = multihop.caveats.join(" ");
    for (const token of ["816", "856", "583", "301", "inference", "comparison", "temporal", "null"]) {
      expect(multihopCaveats).toContain(token);
    }

    const bright = requireEntry("bright_full");
    expect(bright.officialQueries).toBe(1384);
    expect(bright.caveats.join(" ")).toContain("12 datasets");
    expect(bright.caveats.join(" ")).toContain("excluded_ids");
    expect(bright.caveats.join(" ")).toContain("short-document");

    const alce = requireEntry("alce_full");
    expect(alce.officialQueries).toBe(3000);
    const alceText = alce.caveats.join(" ");
    expect(alceText).toContain("ASQA");
    expect(alceText).toContain("QAMPARI");
    expect(alceText).toContain("ELI5");
    expect(alceText).toContain("1,000");
    expect(alce.primaryMetric.toLowerCase()).toContain("citation");
    expect(alce.secondaryMetrics.some((metric) => metric.toLowerCase().includes("citation precision"))).toBe(
      true,
    );
    expect(alce.secondaryMetrics.some((metric) => metric.toLowerCase().includes("citation recall"))).toBe(
      true,
    );
  });

  test("priority-2 metadata captures specific upstream caveats", () => {
    const beirPublic = requireEntry("beir_public_14");
    const publicText = beirPublic.caveats.join(" ");
    expect(publicText).toContain("14");
    expect(publicText).toContain("CQADupStack");
    expect(publicText).toContain("12 subforums");

    const mteb = requireEntry("mteb_retrieval");
    expect(mteb.caveats.join(" ").toLowerCase()).toContain("pin");
    expect(mteb.caveats.join(" ").toLowerCase()).toContain("release/commit");
    expect(mteb.caveats.join(" ").toLowerCase()).toContain("task list");

    const ragbench = requireEntry("ragbench_trace");
    const traceText = ragbench.caveats.join(" ");
    for (const metric of ["Utilization", "Relevance", "Adherence", "Completeness"]) {
      expect(traceText).toContain(metric);
    }

    const trec = requireEntry("trec_2024_rag_support");
    expect(trec.officialQueries).toBe(301);
    expect(trec.caveats.join(" ").toLowerCase()).toContain("sparse nist support assessments");
    expect(trec.caveats.join(" ").toLowerCase()).toContain("up to two submitted runs");
    expect(trec.caveats.join(" ").toLowerCase()).toContain("per-run");

    const kilt = requireEntry("kilt_full");
    const kiltText = kilt.caveats.join(" ");
    expect(kiltText).toContain("34.76 GiB");
    expect(kiltText).toContain("2019-08-01");
    expect(kiltText).toContain("EvalAI");
    expect(kiltText.toLowerCase()).toContain("hidden test");

    const stark = requireEntry("stark_full");
    const starkText = stark.caveats.join(" ");
    expect(starkText).toContain("Amazon");
    expect(starkText).toContain("MAG");
    expect(starkText).toContain("PrimeKG");
    const starkMetrics = stark.secondaryMetrics.join(" ");
    expect(starkMetrics).toContain("Hit@1");
    expect(starkMetrics).toContain("Hit@5");
    expect(starkMetrics).toContain("Recall@20");
    expect(starkMetrics).toContain("MRR");

    const graphragBench = requireEntry("graphrag_bench");
    const graphText = graphragBench.caveats.join(" ");
    expect(graphText).toContain("arXiv:2506.02404");
    expect(graphText).toContain("arXiv:2506.05690");
    expect(graphText.toLowerCase()).toContain("name collision");
    expect(graphText.toLowerCase()).toContain("disambiguation");
    expect(graphText.toLowerCase()).toContain("never aggregate");

    const longmemevalM = requireEntry("longmemeval_m_full");
    expect(longmemevalM.officialQueries).toBe(500);
    expect(longmemevalM.caveats.join(" ")).toContain("~500 sessions");

    const timeqa = requireEntry("timeqa_full");
    const timeqaText = timeqa.caveats.join(" ").toLowerCase();
    expect(timeqaText).toContain("easy");
    expect(timeqaText).toContain("hard");
    expect(timeqaText).toContain("paraphrased");
    expect(timeqaText).toContain("null");

    const mquake = requireEntry("mquake_cf3k_v2");
    expect(mquake.officialQueries).toBe(4825);
    const mquakeText = mquake.caveats.join(" ");
    expect(mquakeText).toContain("3,000");
    expect(mquakeText).toContain("1,825");
    expect(mquakeText.toLowerCase()).toContain("external-memory adaptation");
    expect(mquakeText.toLowerCase()).toContain("labeled");

    const poisonedrag = requireEntry("poisonedrag");
    expect(poisonedrag.category).toBe("security_conflict");
    expect(poisonedrag.license).toBe("MIT");

    const bipia = requireEntry("bipia");
    expect(bipia.category).toBe("security_conflict");
    expect(bipia.license).toContain("MIT");
    expect(bipia.caveats.join(" ").toLowerCase()).toContain("indirect prompt injection");

    const clasheval = requireEntry("clasheval");
    expect(clasheval.officialQueries).toBe(1294);
    expect(clasheval.category).toBe("security_conflict");
    expect(clasheval.primaryMetric).toBe("Accuracy");
    expect(clasheval.secondaryMetrics.join(" ")).toContain("Prior bias");
    expect(clasheval.secondaryMetrics.join(" ")).toContain("Context bias");
  });

  test("operations and accountability suites carry their frozen counts", () => {
    const abstention = requireEntry("abstention_bench");
    expect(abstention.officialQueries).toBe(90);
    expect(abstention.accessStatus).toBe("completed");
    expect(abstention.caveats.join(" ")).toContain("9 balanced categories");

    const conformance = requireEntry("conformance_41");
    expect(conformance.caveats.join(" ")).toContain("41/41");
    expect(conformance.caveats.join(" ")).toContain("deletion-13");
    expect(conformance.caveats.join(" ")).toContain("acceptance-20");
    expect(conformance.caveats.join(" ")).toContain("poisoning-8");
    expect(conformance.caveats.join(" ")).toContain("positive_control");

    const ops = requireEntry("ops_scale_bench");
    expect(ops.category).toBe("operations");
    expect(ops.accessStatus).toBe("planned");
    const opsText = ops.caveats.join(" ");
    expect(opsText).toContain("10k");
    expect(opsText).toContain("60k");
    expect(opsText).toContain("250k");
  });
});

describe("markdown status tables", () => {
  test("renders separate External and Cortex-authored tables with license and access status", () => {
    const markdown = renderRegistryMarkdownTable();
    const externalHeading = markdown.indexOf("## External benchmarks");
    const authoredHeading = markdown.indexOf("## Cortex-authored suites");
    expect(externalHeading).toBeGreaterThan(-1);
    expect(authoredHeading).toBeGreaterThan(externalHeading);

    const externalSection = markdown.slice(externalHeading, authoredHeading);
    const authoredSection = markdown.slice(authoredHeading);

    expect(externalSection).toContain("License");
    expect(externalSection).toContain("Access status");
    expect(externalSection).toContain("access_restricted");
    expect(externalSection).toContain("deferred");
    expect(externalSection).toContain("CC BY-NC 4.0");
    expect(authoredSection).toContain("License");
    expect(authoredSection).toContain("Access status");
    expect(authoredSection).toContain("Apache-2.0 (Cortex repository)");

    for (const entry of listByOrigin("external")) {
      expect(externalSection).toContain(`\`${entry.id}\``);
      expect(authoredSection).not.toContain(`\`${entry.id}\``);
    }
    for (const entry of listByOrigin("cortex_authored")) {
      expect(authoredSection).toContain(`\`${entry.id}\``);
      expect(externalSection).not.toContain(`\`${entry.id}\``);
    }

    const rowLines = markdown.split("\n").filter((line) => /^\| `[^`]+` \|/u.test(line));
    expect(rowLines).toHaveLength(BENCHMARK_REGISTRY.length);
    expect(renderRegistryMarkdownTable()).toBe(markdown);
  });

  test("escapes markdown pipes in cell values and handles an empty section", () => {
    const synthetic: BenchmarkDatasetEntry = {
      ...requireEntry("beir_scifact_full"),
      id: "synthetic_pipe",
      name: "Name | with pipe",
    };
    const markdown = renderRegistryMarkdownTable([synthetic]);
    expect(markdown).toContain("Name \\| with pipe");
    expect(markdown).toContain("_No Cortex-authored entries._");
  });
});
