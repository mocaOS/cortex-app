/**
 * Spec 25 (W66) — multilingual + code-switching benchmark protocol tests.
 *
 * Covers all 12 slices, multi-script authored diagnostic corpus, deterministic
 * scoring with paired bootstrap CI, Spec 25 macro / worst-language floor
 * enforcement, and cached MIRACL/Mr. TyDi/MKQA external loader provenance
 * (missing split -> unmeasured, never mislabelled official).
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MULTILINGUAL_BENCHMARK_SCHEMA,
  MULTILINGUAL_DEFAULT_SEED,
  MULTILINGUAL_LANGUAGE_SLICE_IDS,
  MULTILINGUAL_SLICE_IDS,
  MULTILINGUAL_SLICE_META,
  OFFICIAL_MULTILINGUAL_SPLITS,
  SPEC25_MULTILINGUAL_GATE,
  createAuthoredDiagnosticCorpus,
  createDiagnosticAsciiBaselineArm,
  createDiagnosticUnicodeCandidateArm,
  evaluateMultilingualBenchmark,
  evaluateSpec25MultilingualGate,
  loadOfficialMultilingualCorpus,
  type ExternalSliceLoadResult,
  type MultilingualArm,
  type MultilingualExternalLoader,
  type MultilingualSliceId,
} from "../src/p66-multilingual-eval.ts";

const cleanups: Array<() => void> = [];
afterAll(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

const TMP_ROOT = existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir();

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(TMP_ROOT, prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function scriptText(sliceId: MultilingualSliceId): string {
  const slice = createAuthoredDiagnosticCorpus().slices[sliceId];
  return [
    ...slice.docs.flatMap((d) => [d.title, d.text]),
    ...slice.queries.map((q) => q.query),
  ].join(" ");
}

function relevantRanking(relevance: Record<string, number>): string[] {
  return Object.entries(relevance)
    .filter(([, grade]) => grade > 0)
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([docId]) => docId);
}

/* ----------------------------------------------------- authored corpus */

describe("authored diagnostic multilingual corpus", () => {
  test("defines all 12 frozen slices including code_switch, labelled authored_diagnostic", () => {
    expect([...MULTILINGUAL_SLICE_IDS]).toEqual([
      "en",
      "de",
      "es",
      "fr",
      "pt",
      "zh",
      "ja",
      "ko",
      "ar",
      "hi",
      "ru",
      "code_switch",
    ]);
    expect([...MULTILINGUAL_LANGUAGE_SLICE_IDS]).toEqual([
      "en",
      "de",
      "es",
      "fr",
      "pt",
      "zh",
      "ja",
      "ko",
      "ar",
      "hi",
      "ru",
    ]);

    const corpus = createAuthoredDiagnosticCorpus();
    expect(corpus.corpusKind).toBe("authored_diagnostic");
    expect(corpus.complete).toBe(true);
    expect(corpus.notes.join(" ")).toMatch(/not an official/i);
    expect(Object.keys(corpus.slices).sort()).toEqual([...MULTILINGUAL_SLICE_IDS].sort());

    for (const sliceId of MULTILINGUAL_SLICE_IDS) {
      const slice = corpus.slices[sliceId];
      expect(slice.id).toBe(sliceId);
      expect(slice.status).toBe("measured");
      expect(slice.corpusKind).toBe("authored_diagnostic");
      expect(slice.dataset).toBe("authored_diagnostic");
      expect(slice.docs.length).toBeGreaterThanOrEqual(4);
      expect(slice.queries.length).toBeGreaterThanOrEqual(3);
      expect(slice.splitHash).toMatch(/^[0-9a-f]{64}$/);

      const docIds = new Set(slice.docs.map((d) => d.id));
      const judgedActive = new Set<string>();
      for (const q of slice.queries) {
        const positives = Object.entries(q.relevance).filter(([, g]) => g > 0);
        expect(positives.length).toBeGreaterThanOrEqual(1);
        for (const [docId, grade] of positives) {
          expect(docIds.has(docId)).toBe(true);
          expect(grade).toBeGreaterThan(0);
          judgedActive.add(docId);
        }
      }
      // Every slice carries distractor hard negatives that are not judged relevant.
      const distractorCount = slice.docs.filter((d) => !judgedActive.has(d.id)).length;
      expect(distractorCount).toBeGreaterThanOrEqual(2);
      expect(slice.docs.every((d) => d.title.length > 0 && d.text.length > 0)).toBe(true);
    }
  });

  test("covers Latin, CJK, Arabic, Devanagari, Cyrillic, Greek and mixed-script text", () => {
    for (const sliceId of ["en", "de", "es", "fr", "pt"] as const) {
      expect(scriptText(sliceId)).toMatch(/\p{Script=Latin}/u);
    }
    expect(scriptText("zh")).toMatch(/\p{Script=Han}/u);
    expect(scriptText("ja")).toMatch(/\p{Script=Hiragana}/u);
    expect(scriptText("ja")).toMatch(/\p{Script=Katakana}/u);
    expect(scriptText("ja")).toMatch(/\p{Script=Han}/u);
    expect(scriptText("ko")).toMatch(/\p{Script=Hangul}/u);
    expect(scriptText("ar")).toMatch(/\p{Script=Arabic}/u);
    expect(scriptText("hi")).toMatch(/\p{Script=Devanagari}/u);
    expect(scriptText("ru")).toMatch(/\p{Script=Cyrillic}/u);
    expect(MULTILINGUAL_SLICE_META.code_switch.codeSwitching).toBe(true);
    expect(scriptText("code_switch")).toMatch(/\p{Script=Latin}/u);
    expect(scriptText("code_switch")).toMatch(/\p{Script=Devanagari}/u);
    expect(scriptText("code_switch")).toMatch(/\p{Script=Han}/u);
    expect(scriptText("code_switch")).toMatch(/\p{Script=Greek}/u);
    // Code-switching queries are mixed-script (plus one DE+EN language switch
    // on the shared Latin script).
    let mixedScriptQueries = 0;
    for (const q of createAuthoredDiagnosticCorpus().slices.code_switch.queries) {
      expect(q.query).toMatch(/\p{Script=Latin}/u);
      const scriptsHit = [
        /\p{Script=Latin}/u,
        /\p{Script=Devanagari}/u,
        /\p{Script=Han}/u,
        /\p{Script=Greek}/u,
      ].filter((re) => re.test(q.query)).length;
      if (scriptsHit >= 2) mixedScriptQueries += 1;
    }
    expect(mixedScriptQueries).toBeGreaterThanOrEqual(3);
  });

  test("split hashes and authored corpus construction are deterministic", () => {
    const first = createAuthoredDiagnosticCorpus();
    const second = createAuthoredDiagnosticCorpus();
    expect(first.splitHash).toBe(second.splitHash);
    for (const sliceId of MULTILINGUAL_SLICE_IDS) {
      expect(first.slices[sliceId].splitHash).toBe(second.slices[sliceId].splitHash);
    }
  });
});

/* --------------------------------------------------- scoring + Spec 25 */

describe("multilingual scoring and Spec 25 gate", () => {
  test("reference diagnostic arms score all 12 slices and pass the paired gate deterministically", async () => {
    const corpus = createAuthoredDiagnosticCorpus();
    const baseline = createDiagnosticAsciiBaselineArm();
    const candidate = createDiagnosticUnicodeCandidateArm();
    const options = {
      baselineArm: baseline.id,
      candidateArm: candidate.id,
      bootstrapSeed: 42,
      bootstrapResamples: 250,
    };
    const report = await evaluateMultilingualBenchmark(corpus, [baseline, candidate], options);
    const repeat = await evaluateMultilingualBenchmark(corpus, [baseline, candidate], options);
    expect(report).toEqual(repeat);
    expect(JSON.stringify(report)).toBe(JSON.stringify(repeat));

    expect(report.schema).toBe(MULTILINGUAL_BENCHMARK_SCHEMA);
    expect(report.corpusKind).toBe("authored_diagnostic");
    expect(report.corpusComplete).toBe(true);
    expect(report.perLanguage.length).toBe(12);
    expect(report.comparison.pairedBootstrap.seed).toBe(MULTILINGUAL_DEFAULT_SEED);
    expect(report.comparison.pairedBootstrap.resamples).toBe(250);
    expect(report.comparison.pairedBootstrap.stratification).toBe("per_slice_paired");
    expect(report.comparison.pairedBootstrap.macroDeltaCi95[0]).toBeLessThanOrEqual(
      report.comparison.macroDelta,
    );
    expect(report.comparison.pairedBootstrap.macroDeltaCi95[1]).toBeGreaterThanOrEqual(
      report.comparison.macroDelta,
    );

    for (const sliceReport of report.perLanguage) {
      expect(sliceReport.status).toBe("measured");
      expect(sliceReport.corpusKind).toBe("authored_diagnostic");
      expect(sliceReport.nQueries).toBeGreaterThanOrEqual(3);
      expect(sliceReport.nDocs).toBeGreaterThanOrEqual(4);
      for (const armId of [baseline.id, candidate.id]) {
        const metrics = sliceReport.arms[armId];
        expect(metrics).toBeDefined();
        expect(metrics!.ndcgAt10).toBeGreaterThanOrEqual(0);
        expect(metrics!.ndcgAt10).toBeLessThanOrEqual(1);
        expect(metrics!.recallAt5).toBeGreaterThanOrEqual(0);
        expect(metrics!.recallAt5).toBeLessThanOrEqual(1);
        expect(metrics!.mrrAt10).toBeGreaterThanOrEqual(0);
        expect(metrics!.mrrAt10).toBeLessThanOrEqual(1);
      }
    }

    // Multi-script diagnostic verification: candidate must retrieve all slices
    // well, and must beat the Latin-only baseline on every non-Latin slice.
    for (const sliceId of ["zh", "ja", "ko", "ar", "hi", "ru", "code_switch"] as const) {
      const sliceReport = report.perLanguage.find((s) => s.sliceId === sliceId)!;
      const baseNdcg = sliceReport.arms[baseline.id]!.ndcgAt10;
      const candNdcg = sliceReport.arms[candidate.id]!.ndcgAt10;
      expect(candNdcg).toBeGreaterThanOrEqual(0.99);
      expect(candNdcg).toBeGreaterThan(baseNdcg);
    }
    for (const sliceId of ["en", "de", "es", "fr", "pt"] as const) {
      const sliceReport = report.perLanguage.find((s) => s.sliceId === sliceId)!;
      expect(sliceReport.arms[candidate.id]!.ndcgAt10).toBeGreaterThanOrEqual(0.99);
    }

    expect(report.macro.candidate.nSlices).toBe(12);
    expect(report.macro.baseline.nSlices).toBe(12);
    expect(report.macro.candidate.ndcgAt10).toBeGreaterThanOrEqual(report.macro.baseline.ndcgAt10);
    expect(report.comparison.macroDelta).toBeGreaterThanOrEqual(
      SPEC25_MULTILINGUAL_GATE.macroDeltaFloor,
    );
    expect(report.comparison.worstLanguageDelta).toBeGreaterThanOrEqual(
      SPEC25_MULTILINGUAL_GATE.worstLanguageFloor,
    );
    expect(report.comparison.spec25Gate.status).toBe("pass");
    expect(report.comparison.spec25Gate.passed).toBe(true);
  });

  test("Spec 25 gate enforces macro floor, worst-language floor and 12-slice completeness", () => {
    const allSlices = [...MULTILINGUAL_SLICE_IDS];
    const boundary = evaluateSpec25MultilingualGate({
      measuredSliceIds: allSlices,
      macroDelta: 0.05,
      worstLanguageDelta: -0.02,
      worstLanguage: "hi",
    });
    expect(boundary.status).toBe("pass");
    expect(boundary.passed).toBe(true);
    expect(boundary.macroDeltaPasses).toBe(true);
    expect(boundary.worstLanguagePasses).toBe(true);

    const worstBreach = evaluateSpec25MultilingualGate({
      measuredSliceIds: allSlices,
      macroDelta: 0.12,
      worstLanguageDelta: -0.020001,
      worstLanguage: "ru",
    });
    expect(worstBreach.status).toBe("fail");
    expect(worstBreach.passed).toBe(false);
    expect(worstBreach.macroDeltaPasses).toBe(true);
    expect(worstBreach.worstLanguagePasses).toBe(false);
    expect(worstBreach.reasons.some((r) => r.includes("worst_language_delta_below_floor:ru"))).toBe(true);

    const macroBreach = evaluateSpec25MultilingualGate({
      measuredSliceIds: allSlices,
      macroDelta: 0.049999,
      worstLanguageDelta: 0.01,
      worstLanguage: "en",
    });
    expect(macroBreach.status).toBe("fail");
    expect(macroBreach.macroDeltaPasses).toBe(false);
    expect(macroBreach.worstLanguagePasses).toBe(true);
    expect(macroBreach.reasons.some((r) => r.includes("macro_delta_below_floor"))).toBe(true);

    const missing = evaluateSpec25MultilingualGate({
      measuredSliceIds: allSlices.filter((id) => id !== "hi"),
      macroDelta: 0.4,
      worstLanguageDelta: 0.1,
      worstLanguage: "en",
    });
    expect(missing.status).toBe("unmeasured");
    expect(missing.passed).toBe(false);
    expect(missing.missingSlices).toEqual(["hi"]);
    expect(missing.reasons.some((r) => r.includes("unmeasured_slices:hi"))).toBe(true);
  });

  test("worst-language floor fails a candidate whose macro gain hides one regressed language", async () => {
    const corpus = createAuthoredDiagnosticCorpus();
    const goldByQuery = new Map<string, Record<string, number>>();
    for (const slice of Object.values(corpus.slices)) {
      for (const q of slice.queries) goldByQuery.set(q.id, q.relevance);
    }
    const baseline: MultilingualArm = {
      id: "baseline_hi_only",
      retrieve({ query, sliceId }) {
        const relevance = goldByQuery.get(query.id) ?? {};
        return sliceId === "hi" ? relevantRanking(relevance) : [];
      },
    };
    const candidate: MultilingualArm = {
      id: "candidate_all_but_hi",
      retrieve({ query, sliceId }) {
        const relevance = goldByQuery.get(query.id) ?? {};
        return sliceId === "hi" ? [] : relevantRanking(relevance);
      },
    };
    const report = await evaluateMultilingualBenchmark(corpus, [baseline, candidate], {
      baselineArm: baseline.id,
      candidateArm: candidate.id,
      bootstrapResamples: 50,
    });
    expect(report.corpusComplete).toBe(true);
    expect(report.comparison.macroDelta).toBeGreaterThan(0.5);
    expect(report.comparison.worstLanguage).toBe("hi");
    expect(report.comparison.worstLanguageDelta).toBe(-1);
    expect(report.comparison.spec25Gate.status).toBe("fail");
    expect(report.comparison.spec25Gate.passed).toBe(false);
    expect(report.comparison.spec25Gate.macroDeltaPasses).toBe(true);
    expect(report.comparison.spec25Gate.worstLanguagePasses).toBe(false);
    expect(
      report.comparison.spec25Gate.reasons.some((r) => r.startsWith("worst_language_delta_below_floor:hi")),
    ).toBe(true);
  });

  test("macro floor fails identical arms", async () => {
    const corpus = createAuthoredDiagnosticCorpus();
    const emptyA: MultilingualArm = { id: "empty_a", retrieve: () => [] };
    const emptyB: MultilingualArm = { id: "empty_b", retrieve: () => [] };
    const report = await evaluateMultilingualBenchmark(corpus, [emptyA, emptyB], {
      baselineArm: emptyA.id,
      candidateArm: emptyB.id,
      bootstrapResamples: 20,
    });
    expect(report.comparison.macroDelta).toBe(0);
    expect(report.comparison.worstLanguageDelta).toBe(0);
    expect(report.comparison.spec25Gate.status).toBe("fail");
    expect(report.comparison.spec25Gate.macroDeltaPasses).toBe(false);
    expect(report.comparison.spec25Gate.worstLanguagePasses).toBe(true);
    expect(report.comparison.spec25Gate.reasons.some((r) => r.includes("macro_delta_below_floor"))).toBe(true);
  });
});

/* ---------------------------------------------------- external loader */

describe("official external dataset loader", () => {
  test("missing cached splits are unmeasured and never mislabelled official or authored", async () => {
    const cacheDir = tempDir("p66-ml-empty-");
    const corpus = await loadOfficialMultilingualCorpus({ cacheDir });
    expect(corpus.corpusKind).toBe("official_external");
    expect(corpus.complete).toBe(false);
    expect(corpus.notes.join(" ")).toMatch(/unmeasured/);
    expect(OFFICIAL_MULTILINGUAL_SPLITS.pt.dataset).toBe("mkqa");
    expect(OFFICIAL_MULTILINGUAL_SPLITS.code_switch.normalized).toBe(true);

    for (const sliceId of MULTILINGUAL_SLICE_IDS) {
      const slice = corpus.slices[sliceId];
      expect(slice.status).toBe("unmeasured");
      expect(slice.corpusKind).toBe("unmeasured");
      expect(slice.unmeasuredReason).toBe("missing_cache_file");
      expect(slice.docs).toEqual([]);
      expect(slice.queries).toEqual([]);
      expect(slice.dataset).toBe(OFFICIAL_MULTILINGUAL_SPLITS[sliceId].dataset);
    }

    let calls = 0;
    const countingArm: MultilingualArm = {
      id: "counting",
      retrieve: () => {
        calls += 1;
        return [];
      },
    };
    const other: MultilingualArm = { id: "other", retrieve: () => [] };
    const report = await evaluateMultilingualBenchmark(corpus, [countingArm, other], {
      baselineArm: countingArm.id,
      candidateArm: other.id,
      bootstrapResamples: 25,
    });
    expect(calls).toBe(0);
    expect(report.corpusKind).toBe("official_external");
    expect(report.corpusComplete).toBe(false);
    expect(report.perLanguage.every((s) => s.status === "unmeasured")).toBe(true);
    expect(report.perLanguage.every((s) => s.corpusKind === "unmeasured")).toBe(true);
    expect(report.comparison.spec25Gate.status).toBe("unmeasured");
    expect(report.comparison.spec25Gate.passed).toBe(false);
    expect(report.comparison.spec25Gate.missingSlices.length).toBe(12);
    expect(report.comparison.worstLanguage).toBeNull();
    expect(report.comparison.worstLanguageDelta).toBeNull();
  });

  test("a valid cached JSONL split loads as official_external while missing slices stay unmeasured", async () => {
    const cacheDir = tempDir("p66-ml-zh-");
    const root = join(cacheDir, "miracl", "zh", "test");
    mkdirSync(join(root, "qrels"), { recursive: true });
    writeFileSync(
      join(root, "corpus.jsonl"),
      [
        JSON.stringify({ docid: "zh-1", title: "太阳能", text: "太阳能电池板把阳光转换成电能。" }),
        JSON.stringify({ docid: "zh-2", title: "风能", text: "风力发电机把风能转换成电能。" }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(root, "queries.jsonl"),
      [
        JSON.stringify({ query_id: "zh-q1", query: "太阳能电池板如何转换电能？" }),
        JSON.stringify({ query_id: "zh-unjudged", query: "没有标注的问题" }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(root, "qrels", "test.tsv"),
      ["query-id\tcorpus-id\tscore", "zh-q1\tzh-1\t2"].join("\n") + "\n",
      "utf8",
    );

    const corpus = await loadOfficialMultilingualCorpus({ cacheDir });
    expect(corpus.corpusKind).toBe("official_external");
    expect(corpus.complete).toBe(false);
    const zh = corpus.slices.zh;
    expect(zh.status).toBe("measured");
    expect(zh.corpusKind).toBe("official_external");
    expect(zh.dataset).toBe("miracl");
    expect(zh.docs.length).toBe(2);
    expect(zh.queries.map((q) => q.id)).toEqual(["zh-q1"]);
    expect(zh.splitHash).toMatch(/^[0-9a-f]{64}$/);
    const repeat = await loadOfficialMultilingualCorpus({ cacheDir });
    expect(repeat.slices.zh.splitHash).toBe(zh.splitHash);
    expect(repeat.slices.zh.queries).toEqual(zh.queries);

    for (const sliceId of MULTILINGUAL_SLICE_IDS) {
      if (sliceId === "zh") continue;
      const slice = corpus.slices[sliceId];
      expect(slice.status).toBe("unmeasured");
      expect(slice.corpusKind).toBe("unmeasured");
      expect(slice.corpusKind).not.toBe("authored_diagnostic");
    }

    const goldByQuery = new Map(corpus.slices.zh.queries.map((q) => [q.id, q.relevance]));
    const baseline: MultilingualArm = { id: "base", retrieve: () => [] };
    const candidate: MultilingualArm = {
      id: "cand",
      retrieve: ({ query }) => relevantRanking(goldByQuery.get(query.id) ?? {}),
    };
    const report = await evaluateMultilingualBenchmark(corpus, [baseline, candidate], {
      baselineArm: baseline.id,
      candidateArm: candidate.id,
      bootstrapResamples: 20,
    });
    const zhReport = report.perLanguage.find((s) => s.sliceId === "zh")!;
    expect(zhReport.status).toBe("measured");
    expect(zhReport.corpusKind).toBe("official_external");
    expect(zhReport.arms.cand!.ndcgAt10).toBe(1);
    expect(report.comparison.spec25Gate.status).toBe("unmeasured");
    expect(report.comparison.spec25Gate.missingSlices).not.toContain("zh");
    expect(report.comparison.spec25Gate.missingSlices.length).toBe(11);
    expect(report.comparison.worstLanguage).toBe("zh");
  });

  test("malformed cached split is unmeasured with an explicit reason", async () => {
    const cacheDir = tempDir("p66-ml-bad-");
    const root = join(cacheDir, "mkqa", "pt", "test");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "corpus.jsonl"), "{not json\n", "utf8");
    writeFileSync(join(root, "queries.jsonl"), JSON.stringify({ query_id: "q1", query: "teste" }), "utf8");
    writeFileSync(join(root, "qrels.jsonl"), JSON.stringify({ query_id: "q1", docid: "d1", score: 1 }), "utf8");

    const corpus = await loadOfficialMultilingualCorpus({ cacheDir });
    const pt = corpus.slices.pt;
    expect(pt.status).toBe("unmeasured");
    expect(pt.corpusKind).toBe("unmeasured");
    expect(pt.dataset).toBe("mkqa");
    expect(pt.unmeasuredReason).toMatch(/^invalid_cached_split:/);
  });

  test("loads a cached Mr. TyDi split through descriptor override with dataset provenance", async () => {
    const cacheDir = tempDir("p66-ml-tydi-");
    const root = join(cacheDir, "multilingual", "mr_tydi", "english", "test");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "corpus.jsonl"),
      [
        JSON.stringify({ _id: "tydi-d1", title: "Solar power", text: "Solar panels convert sunlight into electricity." }),
        JSON.stringify({ _id: "tydi-d2", title: "Wind power", text: "Wind turbines convert wind into electricity." }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(root, "queries.jsonl"),
      JSON.stringify({ _id: "tydi-q1", text: "How do solar panels convert sunlight?" }) + "\n",
      "utf8",
    );
    writeFileSync(
      join(root, "qrels.jsonl"),
      JSON.stringify({ query_id: "tydi-q1", corpus_id: "tydi-d1", score: 1 }) + "\n",
      "utf8",
    );
    const corpus = await loadOfficialMultilingualCorpus({
      cacheDir,
      descriptors: {
        en: {
          ...OFFICIAL_MULTILINGUAL_SPLITS.en,
          dataset: "mr_tydi",
          language: "english",
          split: "test",
          notes: ["Mr. TyDi English test split"],
        },
      },
    });
    const en = corpus.slices.en;
    expect(en.status).toBe("measured");
    expect(en.corpusKind).toBe("official_external");
    expect(en.dataset).toBe("mr_tydi");
    expect(en.docs.map((d) => d.id)).toEqual(["tydi-d1", "tydi-d2"]);
    expect(en.queries.map((q) => q.id)).toEqual(["tydi-q1"]);
    expect(en.split).toBe("test");
    expect(corpus.slices.de.status).toBe("unmeasured");
  });

  test("accepts a custom external loader implementation through the interface", async () => {
    const loader: MultilingualExternalLoader = {
      id: "custom-loader",
      async loadSlice(ref): Promise<ExternalSliceLoadResult> {
        if (ref.sliceId === "en") {
          return {
            ref,
            status: "measured",
            corpusKind: "official_external",
            docs: [{ id: "d1", title: "Doc", text: "text" }],
            queries: [{ id: "q1", query: "text", relevance: { d1: 1 } }],
            sourceFiles: ["custom/en.jsonl"],
            splitHash: "a".repeat(64),
            notes: ["custom"],
          };
        }
        return {
          ref,
          status: "unmeasured",
          corpusKind: "unmeasured",
          unmeasuredReason: "custom_absent",
          docs: [],
          queries: [],
          splitHash: "b".repeat(64),
          notes: [],
        };
      },
    };
    const corpus = await loadOfficialMultilingualCorpus({ cacheDir: "/unused", loader });
    expect(corpus.slices.en.status).toBe("measured");
    expect(corpus.slices.en.corpusKind).toBe("official_external");
    expect(corpus.slices.de.status).toBe("unmeasured");
    expect(corpus.slices.de.unmeasuredReason).toBe("custom_absent");
    expect(corpus.complete).toBe(false);
  });
});
