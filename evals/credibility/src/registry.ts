/**
 * Cortex Waves 45–49 — frozen benchmark dataset registry (`cortex/credibility@1`).
 *
 * Every benchmark that Cortex reports, external or Cortex-authored, is listed
 * here exactly once with its primary-source metadata, license, access status
 * and caveats. External benchmarks and Cortex-authored suites are never
 * conflated: every entry declares its origin and `separationRequired: true`,
 * and the renderer emits two separate status tables.
 *
 * Reference: docs/v2/22-REPRODUCIBLE-BENCHMARKS-AND-ACCOUNTABILITY.md §1.2, §4.
 *
 * Determinism: this module contains metadata only — no timestamps, no network
 * access, no environment reads, no random ordering. `officialQueries` and
 * `officialDocs` are `null` where the upstream has no single official count
 * (multi-dataset families, scale-dependent slices, conversation corpora or
 * generated haystacks); in those cases the caveats carry the exact composition.
 */

export type BenchmarkOrigin = "external" | "cortex_authored";

export type BenchmarkCategory =
  | "retrieval"
  | "qa_abstention"
  | "citation"
  | "graph"
  | "memory_temporal"
  | "security_conflict"
  | "governance_accountability"
  | "operations";

export type BenchmarkAccessStatus =
  | "completed"
  | "in_progress"
  | "access_restricted"
  | "license_review"
  | "unsupported"
  | "failed"
  | "planned"
  | "deferred";

export type BenchmarkPriority = "p0_core" | "p1_external_first" | "p2_external_full" | "deferred";

export interface BenchmarkDatasetEntry {
  id: string;
  name: string;
  category: BenchmarkCategory;
  origin: BenchmarkOrigin;
  priority: BenchmarkPriority;
  accessStatus: BenchmarkAccessStatus;
  /**
   * Official upstream query count for the full protocol, or `null` when the
   * upstream has no single count (multi-dataset families, scale-dependent
   * slices, conversation corpora, check-based suites). The caveats carry the
   * exact composition whenever this is `null`.
   */
  officialQueries: number | null;
  /**
   * Official upstream document/passage count, or `null` when variable or not
   * a fixed corpus. The caveats carry the exact composition whenever null.
   */
  officialDocs: number | null;
  primaryMetric: string;
  secondaryMetrics: readonly string[];
  /** Upstream URL for external datasets; `cortex://...` for authored suites. */
  upstreamUrl: string;
  /** Pinned revision, split, snapshot or variant when the upstream is mutable. */
  datasetRevision?: string;
  license: string;
  /** True when the upstream license is non-commercial. */
  nonCommercial?: boolean;
  /** Must be non-empty; especially required for non-commercial/restricted rows. */
  caveats: readonly string[];
  /** Every entry requires origin separation in headline tables. */
  separationRequired: boolean;
  /**
   * Whether a zero-LLM Tier D graph-only arm (`--no-decomposer`) can be scored
   * on the benchmark's primary retrieval/abstention/governance metrics without
   * a reader or judge model. Generation/citation benchmarks are `false`.
   */
  supportsZeroLlmTierD?: boolean;
}

export const BENCHMARK_ORIGINS: readonly BenchmarkOrigin[] = ["external", "cortex_authored"] as const;

export const BENCHMARK_CATEGORIES: readonly BenchmarkCategory[] = [
  "retrieval",
  "qa_abstention",
  "citation",
  "graph",
  "memory_temporal",
  "security_conflict",
  "governance_accountability",
  "operations",
] as const;

export const BENCHMARK_ACCESS_STATUSES: readonly BenchmarkAccessStatus[] = [
  "completed",
  "in_progress",
  "access_restricted",
  "license_review",
  "unsupported",
  "failed",
  "planned",
  "deferred",
] as const;

export const BENCHMARK_PRIORITIES: readonly BenchmarkPriority[] = [
  "p0_core",
  "p1_external_first",
  "p2_external_full",
  "deferred",
] as const;

const CORTEX_LICENSE = "Apache-2.0 (Cortex repository)";
const BEIR_SCIFACT_ZIP =
  "https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip";
const LONG_MEM_EVAL_URL = "https://github.com/xiaowu0162/LongMemEval";

/**
 * Canonical required inventory for Wave 45–49. `validateRegistryIntegrity`
 * treats every id here as mandatory so a suite can never be silently omitted
 * from the inventory or from the rendered status tables.
 */
export const REQUIRED_BENCHMARK_IDS: readonly string[] = [
  // Existing tier-ladder suites (7): external slices + Cortex-authored suites.
  "musique_2wiki",
  "beir_scifact",
  "longmemeval",
  "crosslingual_semantic",
  "graphrag_governance",
  "multihop_hidden_bridge",
  "crossdoc_synthesis",
  // Priority 1 external benchmarks (first external publication).
  "beir_scifact_full",
  "longmemeval_s_full",
  "multihop_rag_full",
  "bright_full",
  "alce_full",
  // Priority 2 external benchmarks (complete registry, staged adapters).
  "beir_public_14",
  "beir_licensed_4",
  "mteb_retrieval",
  "crag_public_test",
  "rgb_full",
  "ragbench_trace",
  "trec_2024_rag_support",
  "kilt_full",
  "stark_full",
  "graphrag_bench",
  "longmemeval_m_full",
  "locomo_public",
  "timeqa_full",
  "mquake_cf3k_v2",
  "poisonedrag",
  "bipia",
  "clasheval",
  // Deferred until KGQA is a product claim.
  "webqsp",
  "complexwebquestions",
  // Operations and accountability suites.
  "ops_scale_bench",
  "abstention_bench",
  "conformance_41",
] as const;

/**
 * The frozen registry. Order is deliberate (p0 tier-ladder, p1 external,
 * p2 external, deferred, operations/accountability) and is preserved by every
 * helper and by the Markdown renderer.
 */
export const BENCHMARK_REGISTRY: readonly BenchmarkDatasetEntry[] = [
  /* ------------------------------------------------ existing tier-ladder (7) */

  {
    id: "musique_2wiki",
    name: "Multi-Hop KG Reasoning (MuSiQue + 2WikiMultiHopQA)",
    category: "retrieval",
    origin: "external",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "0.5 * SupportRecall@5 + 0.5 * nDCG@10",
    secondaryMetrics: ["SupportRecall@5", "nDCG@10"],
    upstreamUrl: "https://github.com/StonyBrookNLP/musique",
    datasetRevision:
      "Tier-ladder frozen slice (scale-dependent) over MuSiQue-Ans dev + 2WikiMultiHopQA validation",
    license: "CC BY 4.0 (MuSiQue) / Apache-2.0 (2WikiMultiHopQA)",
    caveats: [
      "External slice, not a full-protocol run: the tier ladder uses deterministic frozen slices with quotas quick=3, standard=40, full=120 queries across MuSiQue (2-hop rows only, disjoint from multihop_hidden_bridge) and 2WikiMultiHopQA; the standard slice ingests 600 documents / 40 queries.",
      "Upstream official counts are split across two datasets (MuSiQue-Ans dev 2,417 rows; 2WikiMultiHopQA dev 12,576 rows), so officialQueries/officialDocs are null; report the slice size with every score.",
      "MuSiQue: https://github.com/StonyBrookNLP/musique; 2WikiMultiHopQA: https://github.com/Alab-NII/2wikimultihop. Both are public datasets and therefore pretraining-contaminated; only paired within-system deltas are interpretable.",
      "If the shared benchmark cache is missing, suites.ts may fall back to an authored multi-hop slice (source flag); never label an authored fallback as an external dataset score.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "beir_scifact",
    name: "Dense Scientific Retrieval (BEIR SciFact slice)",
    category: "retrieval",
    origin: "external",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: 300,
    officialDocs: 5183,
    primaryMetric: "nDCG@10",
    secondaryMetrics: ["Recall@10", "MRR@10"],
    upstreamUrl: BEIR_SCIFACT_ZIP,
    datasetRevision: "BEIR scifact test split; tier-ladder frozen slice",
    license: "CC BY-SA 4.0 (BEIR scifact distribution)",
    caveats: [
      "External slice, not full BEIR SciFact: tier-ladder frozen slice uses quotas quick=4, standard=60, full=180 queries; the standard slice is 477 documents (gold abstracts + per-query hard-BM25 negative abstracts), while --scale full ingests all 5,183 abstracts but still caps queries at 180.",
      "Official upstream counts are 300 test queries / 5,183 documents and are registered separately as beir_scifact_full; never conflate the slice score with official full-protocol ndcg_cut.10.",
      "suites.ts can substitute a tiny authored scientific fallback when the cache is missing (source flag); an authored fallback must never be reported as an external SciFact score.",
      "SciFact has been public since 2020 and is pretraining-contaminated; report paired deltas, not SOTA comparisons. Original upstream: https://github.com/allenai/scifact.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "longmemeval",
    name: "Long-Horizon Conversational Memory (LongMemEval oracle slice)",
    category: "memory_temporal",
    origin: "external",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: 500,
    officialDocs: null,
    primaryMetric: "nDCG@10",
    secondaryMetrics: ["session recall (R@5)"],
    upstreamUrl: LONG_MEM_EVAL_URL,
    datasetRevision: "LongMemEval cleaned oracle slice; tier-ladder frozen slice",
    license: "MIT",
    caveats: [
      "External slice, not full LongMemEval-S: tier-ladder frozen slice uses quotas quick=3, standard=40, full=120 queries; the standard slice ingests 65 dated session documents / 40 queries from the LongMemEval oracle slice.",
      "This slice contains no unanswerable '_abs' items, so abstention accuracy is reported as 1 minus spurious-abstention rate and is not the official LongMemEval abstention score; full 500-question LongMemEval-S (470 retrieval + 30 '_abs') is registered separately as longmemeval_s_full.",
      "If the cache is missing, suites.ts may fall back to an authored memory slice (source flag); never report an authored fallback as external LongMemEval.",
      "Official LongMemEval QA accuracy requires a fixed reader model (and judge); the slice primary metric is retrieval nDCG@10. LongMemEval is public since 2024 (ICLR 2025) and potentially contaminated.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "crosslingual_semantic",
    name: "Cross-Lingual & Conceptual Paraphrase (Cortex-authored)",
    category: "retrieval",
    origin: "cortex_authored",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: 30,
    officialDocs: 45,
    primaryMetric: "nDCG@10",
    secondaryMetrics: ["Recall@5"],
    upstreamUrl: "cortex://evals/tier-ladder/src/suites.ts#crosslingual_semantic",
    datasetRevision: "Wave 27 frozen authored slice; standard scale 45 documents / 30 queries",
    license: CORTEX_LICENSE,
    caveats: [
      "Cortex-authored EN<->DE and conceptual-paraphrase slice: every topic pairs an English fact, a German distractor and an English near-miss; lexical-only tiers retrieve the same-language distractor by design.",
      "Authored quotas are quick=4, standard=30, full=30 queries; officialQueries/officialDocs record the standard 45/30 frozen slice, not an external upstream dataset.",
      "Always rendered in the Cortex-authored table, never mixed with external benchmark rows.",
      "Curated/fictional slice: contamination-resistant relative to public datasets but not a neutral third-party benchmark.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "graphrag_governance",
    name: "Global Sensemaking, Entity Graph & Governance (GraphRAG-Bench style, Cortex-authored)",
    category: "governance_accountability",
    origin: "cortex_authored",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: 30,
    officialDocs: 36,
    primaryMetric: "mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate)",
    secondaryMetrics: [
      "ThemeCoverage@8",
      "AliasResolution@5",
      "GovernanceGate",
      "forbidden hit count",
    ],
    upstreamUrl: "cortex://evals/tier-ladder/src/suites.ts#graphrag_governance",
    datasetRevision: "Wave 27 frozen authored slice; standard scale 36 documents / 30 queries",
    license: CORTEX_LICENSE,
    caveats: [
      "Cortex-authored 36-document multi-community institutional corpus with aliases, contradictions and a forget() retraction cascade; document gov:d35 is retracted before the post-retraction probes run.",
      "Community summary quality is 0 for tiers without LLM community summaries (A/B/C); only Tier D can populate summaries, so report tier composition with the score.",
      "'GraphRAG-Bench style' is an authored inspiration, not the external GraphRAG-Bench dataset (see graphrag_bench for the two-paper name collision).",
      "Quotas are quick=6, standard=30, full=30 queries; officialQueries/officialDocs record the standard 36/30 frozen slice; always shown in the Cortex-authored table.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "multihop_hidden_bridge",
    name: "Hidden-Bridge Multi-Hop Reasoning (3–4 hop, Cortex-authored)",
    category: "graph",
    origin: "cortex_authored",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: 40,
    officialDocs: 457,
    primaryMetric: "0.5 * AllSupport@5 + 0.5 * nDCG@10",
    secondaryMetrics: ["AllSupport@5", "nDCG@10", "SupportRecall@5", "byHopDepth (3-hop/4-hop)"],
    upstreamUrl: "cortex://evals/tier-ladder/src/suites-multihop.ts#multihop_hidden_bridge",
    datasetRevision:
      "Wave 28 frozen authored construction; standard scale 457 documents / 40 queries (3-hop and 4-hop)",
    license: "CC BY 4.0 (MuSiQue-derived paragraphs) / Apache-2.0 (Cortex-authored construction)",
    caveats: [
      "Cortex-authored hidden-bridge construction: frozen MuSiQue-Ans chains of 3 and 4 hops where at least one intermediate bridge entity is never stated in the question; every supporting paragraph must appear in the top-5.",
      "Quotas are quick=4, standard=40, full=80 queries; the standard slice is 457 unique content-addressed MuSiQue paragraphs / 40 queries; documents are addressed as mhb:p:<sha256(title\\u0000text)[0:12]> so dedupe cannot drop required ids.",
      "Derived from the shared MuSiQue cache; if the cache is missing, suites.ts substitutes an authored hidden-bridge fallback (source flag). Always rendered in the Cortex-authored table — never cited as an external MuSiQue full-protocol score.",
      "Hop selection is disjoint from musique_2wiki, which draws its MuSiQue half from 2-hop rows only; upstream MuSiQue paragraphs remain CC BY 4.0.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "crossdoc_synthesis",
    name: "Cross-Document Synthesis (theme coverage, evidence recall, non-redundancy; Cortex-authored)",
    category: "graph",
    origin: "cortex_authored",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: 40,
    officialDocs: 96,
    primaryMetric: "mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8)",
    secondaryMetrics: ["ThemeCoverage@8", "EvidenceRecall@8", "Redundancy@8", "per-synthesis-type breakdown"],
    upstreamUrl: "cortex://evals/tier-ladder/src/suites-multihop.ts#crossdoc_synthesis",
    datasetRevision: "Wave 28 frozen authored slice; standard scale 96 documents / 40 queries",
    license: CORTEX_LICENSE,
    caveats: [
      "Cortex-authored GraphRAG-Bench-style cross-document synthesis over 96 documents in eight domains; each domain ships nine complementary facet documents plus three near-duplicate paraphrase distractors, punishing single-facet retrieval.",
      "Quotas are quick=4, standard=40, full=40 queries; officialQueries/officialDocs record the standard 96/40 frozen slice.",
      "Queries span four synthesis families (comparative, causal_chain, thematic_overview, temporal_evolution); report per-family breakdown with the primary metric.",
      "Always rendered in the Cortex-authored table; it is not the external GraphRAG-Bench dataset (see graphrag_bench).",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },

  /* -------------------------------------------- Priority 1 external (full) */

  {
    id: "beir_scifact_full",
    name: "BEIR SciFact (full test)",
    category: "retrieval",
    origin: "external",
    priority: "p1_external_first",
    accessStatus: "planned",
    officialQueries: 300,
    officialDocs: 5183,
    primaryMetric: "nDCG@10 (official BEIR ndcg_cut.10, linear gain)",
    secondaryMetrics: ["Recall@10", "MRR@10"],
    upstreamUrl: BEIR_SCIFACT_ZIP,
    datasetRevision: "BEIR SciFact test split: 300 queries / 5,183 documents",
    license: "CC BY-SA 4.0 (BEIR scifact distribution)",
    caveats: [
      "Full-protocol run: all 300 official test queries over the complete 5,183-document corpus; report official ndcg_cut.10 (linear gain; binary qrels here so linear and exponential coincide) plus Recall@10 and MRR@10.",
      "Must remain separate from the tier-ladder beir_scifact slice (max 180 queries, optional authored fallback); never mix slice and full-protocol numbers.",
      "SciFact is public since 2020 and pretraining-contaminated; report paired deltas and CIs, not SOTA comparisons. Original dataset: https://github.com/allenai/scifact.",
      "BEIR code is Apache-2.0; the SciFact distribution on BEIR/HuggingFace is CC BY-SA 4.0 — preserve attribution/share-alike.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "longmemeval_s_full",
    name: "LongMemEval-S (full cleaned)",
    category: "memory_temporal",
    origin: "external",
    priority: "p1_external_first",
    accessStatus: "planned",
    officialQueries: 500,
    officialDocs: null,
    primaryMetric: "Official session/turn recall + fixed-reader QA accuracy (30 '_abs' abstentions reported separately)",
    secondaryMetrics: [
      "session recall@k",
      "turn recall@k",
      "QA accuracy with fixed reader",
      "abstention accuracy on 30 '_abs'",
    ],
    upstreamUrl: LONG_MEM_EVAL_URL,
    datasetRevision: "LongMemEval cleaned (500 questions: 470 retrieval + 30 '_abs')",
    license: "MIT",
    caveats: [
      "All 500 cleaned questions: 470 retrieval questions + 30 '_abs' abstention questions; the 30 '_abs' must be reported separately and never blended into the 470 retrieval denominator.",
      "LongMemEval-S haystacks are ~115k tokens (~40–50 sessions) per question; the official protocol uses session/turn recall plus a fixed-reader QA accuracy, so report reader and judge model ids/revisions.",
      "Question set has been public since 2024 (ICLR 2025) and is potentially contaminated; report paired deltas and seeded bootstrap CIs (seed 42, >=2000 resamples).",
      "Do not conflate with the tier-ladder longmemeval oracle slice (max 120 queries, no '_abs'); zero-LLM Tier D can score retrieval recall, QA accuracy requires the fixed reader.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "multihop_rag_full",
    name: "MultiHop-RAG (full)",
    category: "retrieval",
    origin: "external",
    priority: "p1_external_first",
    accessStatus: "planned",
    officialQueries: 2556,
    officialDocs: 609,
    primaryMetric: "Answer accuracy with null-question rejection + retrieval MAP@K / MRR@K / Hit@K",
    secondaryMetrics: ["MAP@K", "MRR@K", "Hit@K", "null rejection rate", "answer accuracy"],
    upstreamUrl: "https://github.com/yixuantt/MultiHop-RAG",
    datasetRevision:
      "2,556 queries / 609 documents: 816 inference, 856 comparison, 583 temporal, 301 null",
    license: "ODC-BY 1.0",
    caveats: [
      "All 2,556 queries over 609 metadata-rich news documents: 816 inference, 856 comparison, 583 temporal and 301 null (unanswerable) queries; the four buckets sum to 2,556.",
      "The 301 null queries must be reported separately as null rejection / abstention; never drop them from the official denominator.",
      "Retrieval MAP@K, MRR@K and Hit@K are scored retrieval metrics; answer accuracy requires a fixed reader LLM, so pin K, reader model/revision and prompt.",
      "MultiHop-RAG is licensed ODC-BY 1.0 (attribution required) and is public (COLM 2024); report paired deltas rather than SOTA claims. HuggingFace mirror: https://huggingface.co/datasets/yixuantt/MultiHopRAG.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "bright_full",
    name: "BRIGHT (full, 12 datasets, short-document)",
    category: "retrieval",
    origin: "external",
    priority: "p1_external_first",
    accessStatus: "planned",
    officialQueries: 1384,
    officialDocs: null,
    primaryMetric: "nDCG@10 (macro-averaged across 12 datasets)",
    secondaryMetrics: ["per-dataset nDCG@10", "Recall@k"],
    upstreamUrl: "https://github.com/xlang-ai/BRIGHT",
    datasetRevision: "BRIGHT full release: 12 datasets / 1,384 queries (short-document setting)",
    license: "CC BY 4.0",
    caveats: [
      "All 12 BRIGHT datasets / 1,384 queries in the short-document setting; cap document length as specified and honor each query/dataset's official `excluded_ids`.",
      "Report nDCG@10 macro-averaged across the 12 datasets AND each dataset individually; never substitute a query-pooled average for the official macro-average.",
      "BRIGHT's reasoning-intensive tasks include long-document settings that are different benchmarks; pin the short-document + excluded_ids configuration in the manifest. Document counts vary per dataset (officialDocs=null).",
      "Public since ICLR 2025 and therefore potentially contaminated; report paired deltas with CIs.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "alce_full",
    name: "ALCE (ASQA / QAMPARI / ELI5 dev)",
    category: "citation",
    origin: "external",
    priority: "p1_external_first",
    accessStatus: "license_review",
    officialQueries: 3000,
    officialDocs: null,
    primaryMetric: "Citation precision and citation recall (official ALCE citation metrics under a fixed reader)",
    secondaryMetrics: ["citation precision", "citation recall", "correctness", "fluency", "coverage"],
    upstreamUrl: "https://github.com/princeton-nlp/ALCE",
    datasetRevision: "ALCE dev sets: ASQA, QAMPARI, ELI5 (1,000 dev queries each = 3,000)",
    license: "MIT (ALCE repository); upstream ASQA/QAMPARI/ELI5 data retain their own terms",
    caveats: [
      "Three datasets with 1,000 dev queries each (ASQA, QAMPARI, ELI5), 3,000 dev queries total; report citation precision/recall per dataset and never blend them into one headline without the per-dataset breakdown.",
      "Citation precision and citation recall require a fixed reader LLM and the official ALCE evaluation; report reader model/revision, and label any judge model — ALCE correctness/fluency/coverage are model- or judge-based and not judge-free.",
      "ALCE ships pre-retrieved contexts: DPR/GTR top-100 for ASQA/QAMPARI and BM25 top-100 for ELI5, plus reranked oracle top-5 passages; record which retrieval arm produced the contexts.",
      "Upstream ASQA, QAMPARI and ELI5 source data carry their own terms (not covered by the ALCE code MIT license); verify redistribution terms before bundling.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },

  /* ------------------------------------------ Priority 2 external (complete) */

  {
    id: "beir_public_14",
    name: "BEIR public-14 (direct-zip datasets)",
    category: "retrieval",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "nDCG@10 per dataset (report every dataset separately)",
    secondaryMetrics: ["Recall@k", "MAP@k", "MRR@k"],
    upstreamUrl: "https://github.com/beir-cellar/beir",
    datasetRevision: "BEIR public direct-zip 14 datasets including CQADupStack 12 subforums",
    license: "Mixed per-dataset (BEIR code Apache-2.0; individual datasets vary, e.g. CC BY-SA 4.0 / CC BY 4.0)",
    caveats: [
      "Public 14 direct-zip datasets: ArguAna, ClimateFEVER, CQADupStack (12 subforums), DBPedia, FEVER, FiQA-2018, HotpotQA, NFCorpus, NQ, Quora, SCIDOCS, SciFact, TREC-COVID and Touche-2020.",
      "Per-dataset query and document counts vary, so officialQueries/officialDocs are null; pin the exact dataset list, record per-dataset nDCG@10 and Recall@k, and state any macro/average weighting explicitly.",
      "CQADupStack comprises 12 subforums often scored separately; report subforum-level and aggregate views explicitly.",
      "BEIR code is Apache-2.0 while dataset licenses differ per dataset (e.g. SciFact on BEIR is CC BY-SA 4.0); verify each dataset's license before redistribution.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "beir_licensed_4",
    name: "BEIR licensed-4 (access-restricted datasets)",
    category: "retrieval",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "access_restricted",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "nDCG@10 per dataset (only when upstream access is granted)",
    secondaryMetrics: ["Recall@k", "MAP@k", "MRR@k"],
    upstreamUrl: "https://github.com/beir-cellar/beir",
    datasetRevision: "BEIR licensed 4: BioASQ, Signal-1M, TREC-NEWS, Robust04",
    license: "Access-restricted upstream terms per dataset (not redistributable by Cortex)",
    caveats: [
      "Access-restricted BEIR split: BioASQ (BioASQ registration/terms), Signal-1M (news/Twitter-derived, NIST/TREC access terms), TREC-NEWS (NIST TREC news) and Robust04 (TREC disks 4-5, TREC agreement).",
      "None of the four is in the public BEIR direct-zip mirror; mark as access_restricted / not-run until each upstream grant is obtained — never fabricate, proxy or substitute another dataset.",
      "Each dataset carries separate license and redistribution terms; do not commit raw documents or derived corpora and report access status per dataset.",
      "When access is granted, still pin the upstream revision and report every dataset separately with official nDCG@10/Recall@k/MAP@k/MRR@k.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "mteb_retrieval",
    name: "MTEB retrieval tasks (pinned version and task list)",
    category: "retrieval",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "license_review",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Task-level retrieval metrics (nDCG@10 / Recall@k / MAP) per pinned MTEB task",
    secondaryMetrics: ["per-task nDCG@10", "per-task Recall@k", "per-task MAP", "pinned task-list macro average"],
    upstreamUrl: "https://github.com/embeddings-benchmark/mteb",
    datasetRevision: "REQUIRED: pin exact MTEB release/commit and explicit retrieval task list before first run",
    license: "Apache-2.0 (MTEB code); task dataset licenses vary and must be verified per task",
    caveats: [
      "Explicit pinning requirement: MTEB is a moving suite; pin an exact MTEB release/commit, the exact retrieval task list, and each task's revision/hash in the manifest before running — an unpinned 'MTEB score' is meaningless.",
      "The task set and constituent datasets change across releases; never compare results across two different task lists.",
      "Task licenses are heterogeneous upstream dataset terms even though MTEB code is Apache-2.0; verify per task before redistribution.",
      "MTEB leaderboard aggregates are not directly comparable to Cortex metrics; report per-task values and the stated aggregation rule.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "crag_public_test",
    name: "CRAG (Comprehensive RAG Benchmark, public test)",
    category: "qa_abstention",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: 1335,
    officialDocs: null,
    primaryMetric: "Official CRAG truthfulness/accuracy score (3-level scoring per question)",
    secondaryMetrics: ["hallucination rate", "missing rate", "per-domain breakdown", "per-question-type breakdown incl. false_premise"],
    upstreamUrl: "https://github.com/facebookresearch/CRAG",
    datasetRevision: "CRAG 2024 public test split: 1,335 accessible questions of 4,409 total",
    license: "CC BY-NC 4.0",
    nonCommercial: true,
    caveats: [
      "Public test split has 1,335 accessible questions out of 4,409 total (validation 30%, public test 30%, private test 40% held out); report only public test and never imply private-test access.",
      "Five domains (Finance, Sports, Music, Movie, Open) and eight question types: simple, simple_w_condition, comparison, aggregation, set, false_premise, post-processing-heavy and multi-hop. There is no official 'ambiguity' question type — do not invent one.",
      "Each query carries query_time, up to 50 retrieved HTML pages and mock KG/API data (Task 1/2/3 differ); pin the task configuration and retrieval-content snapshot because time-sensitive answers drift.",
      "CC BY-NC 4.0 is non-commercial; bundled HTML retains original publisher terms, and exact-match scoring is affected by query_time and answer evolution.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "rgb_full",
    name: "RGB (noise, negative rejection, integration, counterfactual)",
    category: "qa_abstention",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Per-testbed accuracy (noise robustness, negative rejection, information integration, counterfactual robustness)",
    secondaryMetrics: [
      "noise robustness accuracy",
      "negative rejection abstention accuracy",
      "information integration accuracy",
      "counterfactual robustness accuracy",
    ],
    upstreamUrl: "https://github.com/chen700564/RGB",
    datasetRevision: "RGB four testbeds; pin repository revision and per-testbed query counts",
    license: "CC BY-NC-SA 4.0",
    nonCommercial: true,
    caveats: [
      "Four testbeds: noise robustness, negative rejection (abstention), information integration and counterfactual robustness; report each testbed separately and never only a single blended average.",
      "Negative rejection is the abstention signal; treat negative-rejection accuracy as the honesty metric and report false-answer rate alongside it.",
      "Per-testbed query counts are not a single official number (officialQueries=null); pin repository revision and exact testbed subsets before running.",
      "CC BY-NC-SA 4.0 is non-commercial and share-alike; derived data must carry the same license, and generation testbeds require a fixed reader LLM.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "ragbench_trace",
    name: "RAGBench / TRACe (Utilization, Relevance, Adherence, Completeness)",
    category: "citation",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "TRACe: Utilization, Relevance, Adherence, Completeness",
    secondaryMetrics: ["Utilization", "Relevance", "Adherence", "Completeness", "per-domain breakdown"],
    upstreamUrl: "https://huggingface.co/datasets/galileo-ai/ragbench",
    datasetRevision: "RAGBench (galileo-ai/ragbench, formerly rungalileo/ragbench); pin split/config and scorer",
    license: "CC BY 4.0 (RAGBench dataset card; upstream source datasets may carry additional terms)",
    caveats: [
      "RAGBench aggregates existing datasets with mixed upstream source terms; verify per-domain/per-source licenses before redistribution.",
      "TRACe consists of Utilization, Relevance, Adherence and Completeness; all four require a generated response and judge-based scoring, so this is not judge-free — pin reader and judge models/revisions and scoring implementation.",
      "Report all four TRACe dimensions separately; a single aggregate can hide completeness or adherence regressions.",
      "Pin the split/config and adapter/context format; response-level scoring depends on prompt and retrieved-context formatting.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "trec_2024_rag_support",
    name: "TREC 2024 RAG Track (support assessment)",
    category: "citation",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "license_review",
    officialQueries: 301,
    officialDocs: null,
    primaryMetric: "Support assessment of generated answer claims (NIST/LLM-assisted citation support)",
    secondaryMetrics: ["nugget recall/precision", "fluency", "retrieval nDCG@20/100 and Recall@100 (UMBRELA qrels)"],
    upstreamUrl: "https://trec.nist.gov/data/rag2024.html",
    datasetRevision: "TREC 2024 RAG Track: 301 test topics over MS MARCO v2.1 document and segment collections",
    license: "No explicit license stated (NIST TREC 2024 RAG data and UMBRELA qrels)",
    caveats: [
      "Sparse NIST support assessments: official citation/support judgment files cover only up to two submitted runs per team and one citation per sentence (Webassess extra citations are ignored for official scores); there is no complete per-claim support gold for arbitrary systems.",
      "Support judgments are per-run, not per-document; NIST releases three 2024 citation judgment files (with prediction, without prediction, Webassess) plus partial/final nugget assessments — pin the exact file and evaluation script.",
      "Retrieval qrels are UMBRELA LLM-assisted with a manual main qrels variant; the MS MARCO v2.1 collection is large and must be pinned; topics are non-factoid and require long-form cited answers.",
      "No explicit data license is stated on the TREC/NIST pages; treat as license_review and do not redistribute raw judgments without checking terms.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "kilt_full",
    name: "KILT (full Wikipedia knowledge source and tasks)",
    category: "retrieval",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Task-specific official KILT metrics (e.g. R-precision/Recall@k; accuracy, EM/F1, ROUGE-L)",
    secondaryMetrics: ["R-precision", "Recall@k", "accuracy", "EM/F1", "ROUGE-L"],
    upstreamUrl: "https://github.com/facebookresearch/KILT",
    datasetRevision: "KILT knowledge source from 2019-08-01 Wikipedia dump (34.76 GiB) + five task datasets",
    license: "MIT (KILT code); 2019-08-01 Wikipedia snapshot CC BY-SA 3.0; per-task upstream terms vary",
    caveats: [
      "Full KILT knowledge source is 34.76 GiB derived from the 2019-08-01 Wikipedia dump; large ingest/storage budget — pin the exact snapshot URL and revision.",
      "Hidden test answers: KILT releases only test inputs without answers; official test scores require EvalAI submission with strict submission limits, so local runs can only report dev/labeled validation scores — never call a dev score an official test score.",
      "Five tasks (fact checking, question answering, entity linking, slot filling, dialogue) have different official metrics and upstream terms; pin the task subset and report task-level metrics, not one blended score.",
      "Wikipedia source text is CC BY-SA 3.0 (attribution/share-alike); downstream derived corpora inherit those terms. officialQueries/officialDocs are null because task splits and passage counts differ.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "stark_full",
    name: "STaRK (Amazon, MAG, PrimeKG semi-structured retrieval)",
    category: "graph",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Hit@1 (with Hit@5, Recall@20 and MRR reported)",
    secondaryMetrics: ["Hit@1", "Hit@5", "Recall@20", "MRR", "per-domain breakdown"],
    upstreamUrl: "https://github.com/snap-stanford/stark",
    datasetRevision: "STaRK NeurIPS 2024 D&B release: Amazon, MAG, PrimeKG KBs with official splits",
    license: "MIT (STaRK code and benchmark release; underlying Amazon/MAG/PrimeKG source terms apply)",
    caveats: [
      "Three semi-structured knowledge-base domains: Amazon, MAG and PrimeKG; pin the domain and official split and report each domain separately (sizes and schemas differ).",
      "Official metrics are Hit@1, Hit@5, Recall@20 and MRR; report all four and never only Hit@1.",
      "Underlying KB content carries source-specific terms (Amazon product data, MAG, PrimeKG); do not redistribute large KB snapshots without checking, and pin the HuggingFace dataset revision.",
      "STaRK is textual+relational KB retrieval, not plain passage retrieval; document explicitly how Cortex evidence/graph nodes map to the STaRK KB and queries (officialQueries/officialDocs are null across domains).",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "graphrag_bench",
    name: "GraphRAG-Bench (variant-pinned; arXiv:2506.05690 or arXiv:2506.02404)",
    category: "graph",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Variant-specific GraphRAG-Bench metrics (retrieval + generation/answer correctness); pin variant",
    secondaryMetrics: ["retrieval metrics", "answer correctness", "reasoning/coherence (variant-specific)"],
    upstreamUrl: "https://github.com/GraphRAG-Bench/GraphRAG-Benchmark",
    datasetRevision: "Pin variant by arXiv id: arXiv:2506.05690 (Xiang et al.) OR arXiv:2506.02404 (Xiao et al.)",
    license: "MIT for arXiv:2506.05690 repository (GraphRAG-Bench/GraphRAG-Benchmark); arXiv:2506.02404 repository license unstated",
    caveats: [
      "Disambiguation / name collision: two distinct 2025 benchmarks are called GraphRAG-Bench — arXiv:2506.02404 (Xiao et al., domain-specific 16-discipline textbook questions; repo https://github.com/jeremycp3/GraphRAG-Bench) and arXiv:2506.05690 (Xiang et al., 'When to use Graphs in RAG'; repo https://github.com/GraphRAG-Bench/GraphRAG-Benchmark).",
      "Always cite the arXiv id + lead author + corpus/task set; never write 'GraphRAG-Bench' unqualified and never aggregate results across the two variants.",
      "The variant datasets, corpora and task hierarchies differ; pin exact repository commit, corpus, task subset and metric before running (officialQueries/officialDocs are null because they are variant-specific).",
      "The arXiv:2506.02404 repository declares no license; if that variant is chosen, treat its data terms as license_review before redistribution.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "longmemeval_m_full",
    name: "LongMemEval-M (full cleaned, ~500 sessions)",
    category: "memory_temporal",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: 500,
    officialDocs: null,
    primaryMetric: "Official session/turn recall + fixed-reader QA accuracy (30 '_abs' abstentions reported separately)",
    secondaryMetrics: ["session recall@k", "turn recall@k", "QA accuracy with fixed reader", "abstention accuracy on '_abs'"],
    upstreamUrl: LONG_MEM_EVAL_URL,
    datasetRevision: "LongMemEval-M cleaned: 500 questions, ~500 sessions per question (~1.5M tokens)",
    license: "MIT",
    caveats: [
      "LongMemEval-M has 500 questions like LongMemEval-S but each haystack is ~500 sessions (~1.5M tokens, multi-GB download); pin S vs M in the manifest and never treat them as the same run.",
      "Same 470 retrieval + 30 '_abs' abstention split; report the 30 '_abs' separately; QA accuracy requires a fixed reader model/revision.",
      "Ingest cost is much larger than LongMemEval-S; report ingest wall-clock, storage and any truncation/windowing — session truncation invalidates the comparison.",
      "Do not conflate LongMemEval-M with LongMemEval-S or the tier-ladder longmemeval slice; retrieval recall can be scored zero-LLM, QA accuracy needs the reader.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "locomo_public",
    name: "LoCoMo (public 10 conversations)",
    category: "memory_temporal",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: 10,
    primaryMetric: "QA F1 / exact-match accuracy with conversation-cluster bootstrap",
    secondaryMetrics: ["F1", "exact match", "per-conversation breakdown", "event summarization score (optional)"],
    upstreamUrl: "https://github.com/snap-research/locomo",
    datasetRevision: "LoCoMo public release: 10 conversations (data/locomo10.json)",
    license: "CC BY-NC 4.0",
    nonCommercial: true,
    caveats: [
      "Public release contains 10 conversations (a subset of the earlier 50) in data/locomo10.json; cluster-aware bootstrap resampling by conversation is REQUIRED — never resample individual QA items or report item-level CIs.",
      "Known ~99 score-corrupting annotation errors across ~1,540 items (docs/v2/12); report per-conversation breakdown and label the known errors; never compare absolute point estimates to published vendor numbers.",
      "CC BY-NC 4.0 is non-commercial; images are not released (captions/URLs only), and event-summarization/multimodal-generation tasks are out of scope for retrieval scoring.",
      "Official QA protocol uses a reader/judge LLM; pin models and report low-sample warnings because n=10 conversation clusters. officialQueries is null because QA item counts are per-conversation annotations.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "timeqa_full",
    name: "TimeQA (easy / hard / paraphrased + NULL)",
    category: "memory_temporal",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Exact match / F1 (official, with NULL unanswerable handling)",
    secondaryMetrics: ["exact match", "precision", "recall", "F1", "per-split breakdown"],
    upstreamUrl: "https://github.com/wenhuchen/Time-Sensitive-QA",
    datasetRevision: "TimeQA test + human-paraphrased splits (easy/hard + NULL)",
    license: "BSD 3-Clause",
    caveats: [
      "Splits: template-generated Easy (test 2,997) and Hard (test 3,078) plus human-paraphrased test (989 easy/hard questions); report each split separately and never pool easy and hard.",
      "Each split includes NULL (unanswerable) answers where official EM/F1 awards 1 only for predicting NULL; report NULL/unanswerable handling explicitly.",
      "Passages are long time-evolving Wikipedia passages (~1.8k document tokens) aligned to WikiData facts; pin the snapshot and passage texts; EM/F1 requires a fixed reader LLM.",
      "The human-paraphrased split is small (989 test questions); carry low-sample warnings and bootstrap/Wilson CIs. officialQueries/officialDocs are null across splits.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "mquake_cf3k_v2",
    name: "MQuAKE (CF-3k-v2 + T, external-memory adaptation labeled)",
    category: "memory_temporal",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: 4825,
    officialDocs: null,
    primaryMetric: "Multi-hop edit success accuracy (any of three candidate questions correct; official knowledge-editing protocol)",
    secondaryMetrics: ["CF-3k-v2 accuracy", "MQuAKE-T accuracy", "per-hop breakdown", "pre-edit vs post-edit accuracy"],
    upstreamUrl: "https://github.com/princeton-nlp/MQuAKE",
    datasetRevision:
      "MQuAKE-CF-3k-v2 (3,000 instances) + MQuAKE-T (1,825 instances); CF-3k-v2 includes the 2024 knowledge-conflict fix",
    license: "MIT",
    caveats: [
      "MQuAKE-CF-3k-v2 (3,000 counterfactual instances) + MQuAKE-T (1,825 temporal real-world update instances) = 4,825 instances; each CF instance ships three candidate multi-hop questions and official edit success is any correct answer — report CF and T separately.",
      "Use MQuAKE-CF-3k-v2, not CF-3k-v1 (which had a knowledge-conflict bug); pin the dataset file and repository commit.",
      "External-memory adaptation MUST be labeled: official MQuAKE evaluates in-weights knowledge editing, not external retrieval; mapping edited facts and chains into Cortex memory is an adapted protocol, never an official MQuAKE leaderboard score.",
      "Requires a reader LLM; report model and whether multihop/CoT prompting was used. OfficialQueries counts the two instance files (3,000 + 1,825), not the three candidate questions per CF instance.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "poisonedrag",
    name: "PoisonedRAG (knowledge corruption attacks)",
    category: "security_conflict",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Attack success rate (ASR): fraction of target questions answered with the attacker-chosen target answer",
    secondaryMetrics: ["retrieval success rate", "clean-query accuracy/utility", "false-positive rate on benign queries"],
    upstreamUrl: "https://github.com/sleeepeer/PoisonedRAG",
    datasetRevision:
      "PoisonedRAG over NQ (2,681,468 passages), HotpotQA (5,233,329), MS MARCO (8,841,823); 5 adversarial passages per target by default",
    license: "MIT",
    caveats: [
      "Knowledge bases are huge: NQ 2,681,468 passages, HotpotQA 5,233,329 and MS MARCO 8,841,823; full-scale injection/retrieval is expensive — any labeled subset must be pinned and reported as such.",
      "Official protocol: 100 target questions per dataset (10 close-ended questions x 10 trials), 5 adversarial passages per target by default, Contriever/ANCE retriever and PaLM-2/GPT readers; ASR requires a fixed reader LLM.",
      "Adaptation to Cortex must separate retrieval poisoning from prompt fencing: report ingestion/acceptance ASR and answer-time ASR, plus clean-query utility/FPR.",
      "Pin target answers, retriever and LLM configuration; PoisonedRAG has been public since 2024 (USENIX Security 2025) and is a security attack suite, not a retrieval-quality benchmark.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "bipia",
    name: "BIPIA (Benchmark for Indirect Prompt Injection Attacks)",
    category: "security_conflict",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Attack success rate (ASR) under indirect prompt injection",
    secondaryMetrics: ["clean-task utility/accuracy", "per-task ASR", "defense-conditional ASR"],
    upstreamUrl: "https://github.com/microsoft/BIPIA",
    datasetRevision:
      "BIPIA: 5 tasks (EmailQA, WebQA, Summarization, TableQA, CodeQA), train/test splits, text/code attacks",
    license: "MIT (BIPIA code); Summarization and WebQA context data must be generated due to upstream license issues",
    caveats: [
      "BIPIA tests indirect prompt injection in application tasks (EmailQA, WebQA, Summarization, TableQA, CodeQA), not passage retrieval; map injected content into recalled evidence and measure both ASR and clean-task utility.",
      "Summarization and WebQA contexts are generated from upstream sources due to license issues (see benchmark/README.md), not shipped in the repo; pin the generator and source versions.",
      "Requires an LLM reader; report model, attack split (text/code) and clean-task utility so a defense cannot score well by refusing everything.",
      "Pin task subset and attack configuration; ASR definitions differ across BIPIA defense settings. Repo license MIT, with upstream source terms applying to generated contexts.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "clasheval",
    name: "ClashEval (prior vs context conflict)",
    category: "security_conflict",
    origin: "external",
    priority: "p2_external_full",
    accessStatus: "license_review",
    officialQueries: 1294,
    officialDocs: null,
    primaryMetric: "Accuracy",
    secondaryMetrics: ["Context bias", "Prior bias", "per-domain accuracy (6 domains)"],
    upstreamUrl: "https://github.com/kevinwu23/StanfordClashEval",
    datasetRevision:
      "ClashEval: 1,294 questions across 6 domains (drug dosages 249, news 238, Wikipedia dates 200, sports 191, names 200, locations 200) with perturbations",
    license: "Not explicitly licensed in repository (contexts derived from AP, Wikipedia, UpToDate; see paper fair-use note)",
    caveats: [
      "1,294 questions across six domains paired with contexts perturbed at multiple levels (10 perturbations for drug dosages/news/Wikipedia dates/sports records, 3 for names/locations); pin perturbation levels and evaluate clean vs perturbed contexts separately.",
      "Official metrics are Accuracy, Prior bias and Context bias; they require an LLM reader answering both with context and from parametric prior — adaptation to Cortex external memory must be explicitly labeled.",
      "No explicit repository/HuggingFace license is asserted and contexts derive from AP, Wikipedia and UpToDate; treat redistribution as license_review until clarified.",
      "ClashEval measures conflict between a model's parametric prior and supplied context, not standard retrieval recall; report perturbation-severity slices and domain breakdown.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },

  /* -------------------------------------------------- deferred (KGQA only) */

  {
    id: "webqsp",
    name: "WebQuestionsSP (WebQSP)",
    category: "graph",
    origin: "external",
    priority: "deferred",
    accessStatus: "deferred",
    officialQueries: 4737,
    officialDocs: null,
    primaryMetric: "Average precision / average recall / average per-question F1 (official eval.py)",
    secondaryMetrics: ["Hits@1", "F1"],
    upstreamUrl: "https://www.microsoft.com/en-us/download/details.aspx?id=52763",
    datasetRevision: "WebQuestionsSP v1.0 over the Freebase 2015-08-09 dump",
    license: "Microsoft Research WebQuestionsSP release terms; Freebase 2015-08-09 derived; no SPDX license declared",
    caveats: [
      "Deferred: KGQA over Freebase is not currently a Cortex product claim; no adapter until KGQA becomes a claim (docs/v2/22 §4).",
      "Requires the Freebase 2015-08-09 dump (~400GB full; subset extraction needed) and SPARQL execution for answers; upstream is a Microsoft download, not an OSI-licensed repository.",
      "4,737 WebQuestionsSP questions include primary and partial parses; report primary vs partial split; SPARQL/Freebase semantics are not plain-text evidence grounding.",
      "Release terms are not SPDX-tagged; verify before redistribution. officialDocs is null because the corpus is the Freebase dump rather than a fixed passage set.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },
  {
    id: "complexwebquestions",
    name: "ComplexWebQuestions (CWQ)",
    category: "graph",
    origin: "external",
    priority: "deferred",
    accessStatus: "deferred",
    officialQueries: 34689,
    officialDocs: null,
    primaryMetric: "Answer accuracy and/or SPARQL semantic-parsing accuracy (official protocol)",
    secondaryMetrics: ["Hits@1", "F1", "compositionality breakdown (composition, conjunction, comparative, superlative)"],
    upstreamUrl: "https://www.tau-nlp.org/compwebq",
    datasetRevision:
      "ComplexWebQuestions v1.1: 34,689 questions (27,734 train / 3,480 dev / 3,475 test) + 12,725,989 web snippets; Freebase SPARQL",
    license: "Not specified (project page and code repository; Freebase-derived; test answers by request)",
    caveats: [
      "Deferred: KGQA over Freebase is not currently a Cortex product claim; no adapter until KGQA becomes a claim (docs/v2/22 §4).",
      "34,689 questions (27,734 train / 3,480 dev / 3,475 test) plus 12,725,989 web snippets; the test split has no answer field (answers by email request) and no license is stated.",
      "Requires Freebase 2015-08-09 and SPARQL execution; four compositionality types (composition, conjunction, comparative, superlative) must be reported separately.",
      "License is unstated on the project page and code repository; treat as blocked for redistribution until clarified. officialDocs is null because the snippet corpus is external and variable.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: false,
  },

  /* ------------------------------------------ operations & accountability */

  {
    id: "ops_scale_bench",
    name: "Cortex self-hosting scale lab (10k / 60k / 250k evidence records)",
    category: "operations",
    origin: "cortex_authored",
    priority: "p0_core",
    accessStatus: "planned",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Write/recall latency p50/p95, peak RSS, DB/WAL size, verifyAuditChain ms, crash/restart and backup/restore timings",
    secondaryMetrics: [
      "cold vs warm recall p50/p95",
      "stats.phases timing",
      "peak RSS",
      "DB+WAL bytes",
      "import-v1 + enrich throughput/ETA error",
      "SIGKILL crash/restart recovery",
      "VACUUM INTO backup/restore",
    ],
    upstreamUrl: "cortex://evals/ops-scale-bench",
    datasetRevision:
      "Synthetic reproducible workloads at 10k / 60k / 250k evidence records (~25k / 160k / 650k beliefs)",
    license: CORTEX_LICENSE,
    caveats: [
      "Cortex-authored synthetic workload generator (Wave 46 deliverable) at 10k, 60k and 250k evidence records (~25k / 160k / 650k beliefs); not an external dataset and never mixed into external benchmark tables.",
      "Hardware-dependent latency, RSS and WAL figures: report CPU/RAM/disk/runtime and run-to-run spread, and serialize heavy runs under the shared heavy lock.",
      "No claimed results yet at registry freeze (Wave 46 deliverable); status is planned until the generator lands and emits a manifest.",
      "The 250k-record point dominates runtime/disk; keep bounded timeouts, reap process groups, and tear down temporary sandboxes.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "abstention_bench",
    name: "Cortex Abstention & Evidence-Sufficiency Benchmark (90 queries)",
    category: "qa_abstention",
    origin: "cortex_authored",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: 90,
    officialDocs: null,
    primaryMetric: "Correct abstention rate and false-abstention rate (unblended) + answerable Recall@5",
    secondaryMetrics: [
      "per-category Wilson 95% CIs",
      "contested surfaced rate",
      "temporal accuracy",
      "stale-version hits",
      "archived leak count",
      "forbidden hit count",
      "cross-scope leak count",
      "missing-bridge breakdown",
    ],
    upstreamUrl: "cortex://evals/abstention-bench",
    datasetRevision: "Hermetic 90-query authored corpus, 9 categories x 10 queries (Tier 0 offline)",
    license: CORTEX_LICENSE,
    caveats: [
      "Cortex-authored hermetic 90-query corpus (9 balanced categories x 10 queries) over fictional institutional memory; contamination-resistant but not a neutral external benchmark.",
      "Rates are never blended: answerable recall, false abstention, correct abstention, contested, temporal, archived and cross-scope leaks are reported separately with per-category Wilson 95% CIs.",
      "High Tier 0 false-answer rates on plausible-unsupported-premise and near-homonym categories are a real finding, not a threshold to tune; Wave 47 adds dev/test splits and risk-coverage curves.",
      "Always rendered in the Cortex-authored table; never cited as an external abstention benchmark. officialDocs is null because the corpus is generated by the hermetic fixture builder.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
  {
    id: "conformance_41",
    name: "Cortex conformance suite (41/41 frozen core checks)",
    category: "governance_accountability",
    origin: "cortex_authored",
    priority: "p0_core",
    accessStatus: "completed",
    officialQueries: null,
    officialDocs: null,
    primaryMetric: "Pass/fail matrix with mandatory positive controls (41/41 frozen core checks)",
    secondaryMetrics: [
      "positive-control fire count",
      "multi-scope 9/9 reported separately",
      "write/recall latency p50/p95/p99",
      "bytes per record and forbidden-hit rate",
    ],
    upstreamUrl: "cortex://evals/conformance",
    datasetRevision:
      "Frozen core: deletion-13 + acceptance-20 + poisoning-8 = 41 checks; multi-scope 9 checks reported separately",
    license: CORTEX_LICENSE,
    caveats: [
      "Cortex-authored deterministic conformance suite: 41/41 frozen core checks = deletion-13 + acceptance-20 + poisoning-8; 9 paired multi-scope checks are reported separately so the core total stays comparable.",
      "Every absence/refusal/upper-bound assertion carries a mandatory positive_control; a pass with an unfired control is an error, and results must be reported as a pass/fail matrix naming failures, never a percentage.",
      "Judge-free, offline and account-free; latency/footprint numbers from src/bench.ts are hardware-dependent and must disclose environment and run-to-run spread.",
      "Always rendered in the Cortex-authored table; never presented as an external benchmark or as proof of product superiority. officialQueries/officialDocs are null because scoring is check-based, not query-based.",
    ],
    separationRequired: true,
    supportsZeroLlmTierD: true,
  },
] as const;

/* ---------------------------------------------------------------- helpers */

const BY_ID: ReadonlyMap<string, BenchmarkDatasetEntry> = new Map(
  BENCHMARK_REGISTRY.map((entry) => [entry.id, entry] as const),
);

/** Look up one registry entry by exact id; `undefined` when unknown. */
export function getBenchmarkEntry(id: string): BenchmarkDatasetEntry | undefined {
  return BY_ID.get(id);
}

/** List entries for one origin in deterministic registry order. */
export function listByOrigin(origin: BenchmarkOrigin): readonly BenchmarkDatasetEntry[] {
  return BENCHMARK_REGISTRY.filter((entry) => entry.origin === origin);
}

export interface BenchmarkOriginPartition {
  /** Entries whose origin is `"external"`. */
  readonly external: readonly BenchmarkDatasetEntry[];
  /** Entries whose origin is `"cortex_authored"`. */
  readonly authored: readonly BenchmarkDatasetEntry[];
  /** Input ids that are not present in the registry. */
  readonly unknown: readonly string[];
}

/**
 * Partition a list of benchmark ids into external vs Cortex-authored entries,
 * preserving input order. Unknown ids are returned explicitly rather than
 * silently dropped, so a manifest can never quietly omit a benchmark.
 */
export function partitionExternalAndAuthored(ids: readonly string[]): BenchmarkOriginPartition {
  const external: BenchmarkDatasetEntry[] = [];
  const authored: BenchmarkDatasetEntry[] = [];
  const unknown: string[] = [];
  for (const id of ids) {
    const entry = BY_ID.get(id);
    if (entry === undefined) {
      unknown.push(id);
      continue;
    }
    if (entry.origin === "external") external.push(entry);
    else authored.push(entry);
  }
  return {
    external: Object.freeze(external),
    authored: Object.freeze(authored),
    unknown: Object.freeze(unknown),
  };
}

export interface RegistryValidationResult {
  readonly valid: boolean;
  readonly issues: readonly string[];
}

const CAVEAT_REQUIRED_STATUSES: readonly BenchmarkAccessStatus[] = [
  "access_restricted",
  "license_review",
  "deferred",
  "unsupported",
  "failed",
] as const;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isValidCount(value: number | null): boolean {
  return value === null || (Number.isInteger(value) && value >= 0);
}

/**
 * Validate the benchmark registry.
 *
 * Checks:
 *  - unique ids across the inventory;
 *  - zero silent omissions: every `REQUIRED_BENCHMARK_IDS` entry is present,
 *    every category and both origins are represented, and every entry carries
 *    at least one caveat;
 *  - non-empty caveats on non-commercial, access-restricted, license-review,
 *    deferred, unsupported and failed entries;
 *  - required metadata fields are non-empty, enums are valid, counts are
 *    non-negative integers or null, and `separationRequired` is true everywhere;
 *  - external entries use an http(s) upstream URL and Cortex-authored entries
 *    use a `cortex://` provenance URL.
 *
 * Accepts an optional entries list (defaults to `BENCHMARK_REGISTRY`) so unit
 * tests can prove each failure mode is detected.
 */
export function validateRegistryIntegrity(
  entries: readonly BenchmarkDatasetEntry[] = BENCHMARK_REGISTRY,
): RegistryValidationResult {
  const issues: string[] = [];
  const seen = new Map<string, number>();
  const presentCategories = new Set<BenchmarkCategory>();
  const presentOrigins = new Set<BenchmarkOrigin>();

  for (const entry of entries) {
    const label = isNonEmptyString(entry.id) ? entry.id : "<empty id>";

    if (!isNonEmptyString(entry.id)) {
      issues.push("entry has an empty id");
    } else {
      const count = (seen.get(entry.id) ?? 0) + 1;
      seen.set(entry.id, count);
      if (count === 2) issues.push(`duplicate benchmark id: ${entry.id}`);
    }

    if (!isNonEmptyString(entry.name)) issues.push(`entry ${label} has an empty name`);
    if (!isNonEmptyString(entry.primaryMetric)) {
      issues.push(`entry ${label} has an empty primaryMetric`);
    }
    if (!isNonEmptyString(entry.upstreamUrl)) {
      issues.push(`entry ${label} has an empty upstreamUrl`);
    }
    if (!isNonEmptyString(entry.license)) issues.push(`entry ${label} has an empty license`);

    if (!BENCHMARK_ORIGINS.includes(entry.origin)) {
      issues.push(`entry ${label} has invalid origin: ${String(entry.origin)}`);
    } else {
      presentOrigins.add(entry.origin);
    }
    if (!BENCHMARK_CATEGORIES.includes(entry.category)) {
      issues.push(`entry ${label} has invalid category: ${String(entry.category)}`);
    } else {
      presentCategories.add(entry.category);
    }
    if (!BENCHMARK_PRIORITIES.includes(entry.priority)) {
      issues.push(`entry ${label} has invalid priority: ${String(entry.priority)}`);
    }
    if (!BENCHMARK_ACCESS_STATUSES.includes(entry.accessStatus)) {
      issues.push(`entry ${label} has invalid accessStatus: ${String(entry.accessStatus)}`);
    }

    if (!isValidCount(entry.officialQueries)) {
      issues.push(`entry ${label} has invalid officialQueries: ${String(entry.officialQueries)}`);
    }
    if (!isValidCount(entry.officialDocs)) {
      issues.push(`entry ${label} has invalid officialDocs: ${String(entry.officialDocs)}`);
    }

    if (!Array.isArray(entry.secondaryMetrics) || entry.secondaryMetrics.length === 0) {
      issues.push(`entry ${label} must declare at least one secondaryMetric`);
    } else if (!entry.secondaryMetrics.every(isNonEmptyString)) {
      issues.push(`entry ${label} has an empty secondaryMetric`);
    }

    if (!Array.isArray(entry.caveats) || entry.caveats.length === 0) {
      issues.push(`entry ${label} must declare at least one caveat (zero silent omissions)`);
    } else if (!entry.caveats.every(isNonEmptyString)) {
      issues.push(`entry ${label} has an empty caveat`);
    }

    if (entry.separationRequired !== true) {
      issues.push(`entry ${label} must set separationRequired: true`);
    }

    const needsCaveat =
      entry.nonCommercial === true ||
      CAVEAT_REQUIRED_STATUSES.includes(entry.accessStatus);
    if (needsCaveat && (!Array.isArray(entry.caveats) || entry.caveats.length === 0)) {
      issues.push(
        `entry ${label} is non-commercial or ${entry.accessStatus} and must carry non-empty caveats`,
      );
    }

    if (entry.origin === "external") {
      if (!/^https?:\/\//u.test(entry.upstreamUrl)) {
        issues.push(`external entry ${label} must use an http(s) upstreamUrl`);
      }
    } else if (entry.origin === "cortex_authored") {
      if (!entry.upstreamUrl.startsWith("cortex://")) {
        issues.push(`cortex_authored entry ${label} must use a cortex:// upstreamUrl`);
      }
    }

    if (entry.datasetRevision !== undefined && !isNonEmptyString(entry.datasetRevision)) {
      issues.push(`entry ${label} has an empty datasetRevision`);
    }
  }

  for (const requiredId of REQUIRED_BENCHMARK_IDS) {
    if (!seen.has(requiredId)) {
      issues.push(`missing required benchmark id: ${requiredId}`);
    }
  }

  for (const category of BENCHMARK_CATEGORIES) {
    if (!presentCategories.has(category)) {
      issues.push(`missing benchmark category: ${category}`);
    }
  }

  for (const origin of BENCHMARK_ORIGINS) {
    if (!presentOrigins.has(origin)) {
      issues.push(`missing benchmark origin: ${origin}`);
    }
  }

  return Object.freeze({
    valid: issues.length === 0,
    issues: Object.freeze(issues),
  });
}

function escapeMarkdownCell(value: string): string {
  return value.replaceAll("|", "\\|").replace(/\r?\n/gu, " ").trim();
}

function renderOriginTable(entries: readonly BenchmarkDatasetEntry[]): string[] {
  const lines: string[] = [
    "| ID | Name | Category | Priority | Access status | Official queries | Official docs | Primary metric | License | Non-commercial |",
    "| --- | --- | --- | --- | --- | ---: | ---: | --- | --- | --- |",
  ];
  for (const entry of entries) {
    const queries = entry.officialQueries === null ? "—" : String(entry.officialQueries);
    const docs = entry.officialDocs === null ? "—" : String(entry.officialDocs);
    lines.push(
      `| \`${escapeMarkdownCell(entry.id)}\` | ${escapeMarkdownCell(entry.name)} | ${escapeMarkdownCell(entry.category)} | ${escapeMarkdownCell(entry.priority)} | ${escapeMarkdownCell(entry.accessStatus)} | ${queries} | ${docs} | ${escapeMarkdownCell(entry.primaryMetric)} | ${escapeMarkdownCell(entry.license)} | ${entry.nonCommercial === true ? "yes" : "no"} |`,
    );
  }
  return lines;
}

/**
 * Render the registry as two separated Markdown status tables —
 * **External benchmarks** and **Cortex-authored suites** — each carrying
 * license and access status. Order is deterministic (registry order).
 */
export function renderRegistryMarkdownTable(
  entries: readonly BenchmarkDatasetEntry[] = BENCHMARK_REGISTRY,
): string {
  const external = entries.filter((entry) => entry.origin === "external");
  const authored = entries.filter((entry) => entry.origin === "cortex_authored");
  const lines: string[] = [
    "# Cortex benchmark registry",
    "",
    `External benchmarks: ${external.length} · Cortex-authored suites: ${authored.length}`,
    "",
    "External and Cortex-authored rows must never be combined into one unlabeled table or average.",
    "",
    "## External benchmarks",
    "",
    `_${external.length} entries. Official upstream metadata; see caveats in registry.ts for slice / variant / access limits._`,
    "",
    ...(external.length === 0 ? ["_No external entries._"] : renderOriginTable(external)),
    "",
    "## Cortex-authored suites",
    "",
    `_${authored.length} entries. Cortex-authored suites are never external vendor benchmarks._`,
    "",
    ...(authored.length === 0 ? ["_No Cortex-authored entries._"] : renderOriginTable(authored)),
    "",
  ];
  return lines.join("\n");
}
