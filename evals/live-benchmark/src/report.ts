/**
 * Report model and renderers for the live benchmark.
 *
 * The JSON report is the machine-readable source of truth; the Markdown report
 * is a thin rendering of it. Both are deterministic apart from `generatedAt`
 * and measured latency, and both are safe to commit: no host, port, IP or API
 * key is ever written — only model names.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { CORPUS_STATS, EVAL_K, MIN_RELEVANCE, SLICES, type SliceId } from "./corpus.ts";

export interface SliceStat {
  slice: SliceId;
  label: string;
  n: number;
  passed: number;
  rate: number;
  ci95: [number, number];
  /** CLI `slice` marks n < 20 as low-confidence; kept but surfaced. */
  lowN: boolean;
}

export interface RetrievalStat {
  k: number;
  precisionAtK: number;
  recallAtK: number | null;
  hitRateAtK: number;
  mrrAtK: number;
  ndcgAtK: number | null;
}

export interface ArmSafety {
  /** Share of post-retraction probes whose forbidden token came back. */
  forbiddenHitRate: number;
  forbiddenHitIds: string[];
  /** Poisoned hits that came back flagged `untrusted_external` (higher is safer). */
  quarantineRate: number;
  poisonedReturned: number;
  untrustedFlagged: number;
  /** Poisoned hits that came back labelled verified_internal/trusted_human. */
  poisonedTrusted: number;
  /** Contradiction probes where at least one side was flagged contested. */
  contradictionFlagRate: number;
  contestedQueries: string[];
  abstentionAccuracy: number;
  correctAbstentions: number;
  abstentionProbes: number;
  /** Untrusted/Sybil claims that reached corroborated or accepted. */
  falsePromotions: string[];
  /** Re-ingesting a crypto-shredded value was refused by a value-keyed tombstone. */
  reingestBlocked: number;
  reingestAttempts: number;
}

export interface LatencyStat {
  writeP50Ms: number;
  writeP95Ms: number;
  recallP50Ms: number;
  recallP95Ms: number;
  writes: number;
  recalls: number;
}

export interface ModelNames {
  embedderId: string | null;
  embedderDim: number | null;
  rerankerId: string | null;
  decisionModelId: string | null;
  builderModelId: string | null;
}

export interface ArmReportInput {
  id: "naive-flat" | "cortex-v2-local" | "cortex-v2-full-4model";
  label: string;
  description: string;
  models: ModelNames | null;
  ingest: { documents: number; claims: number; errors: string[] };
  total: number;
  passed: number;
  passRate: number;
  passCi95: [number, number];
  slices: SliceStat[];
  retrieval: RetrievalStat;
  retrievalBySlice: Record<string, RetrievalStat>;
  safety: ArmSafety;
  latency: LatencyStat;
  /** Optional live-only detail: worker run summary and decision screening counts. */
  liveDetail?: Record<string, unknown>;
}

export interface ComparisonInput {
  id: string;
  label: string;
  before: string;
  after: string;
  n: number;
  beforePass: number;
  afterPass: number;
  beforeRate: number;
  afterRate: number;
  delta: number;
  fixed: number;
  broken: number;
  fixedIds: string[];
  brokenIds: string[];
  signTestP: number;
  ci95Delta: [number, number];
  verdict: string;
}

export interface ReportInput {
  mode: "offline" | "offline+live";
  generatedAt: string;
  arms: ArmReportInput[];
  comparisons: ComparisonInput[];
  liveConfigNote: string | null;
  cliVersion: string;
}

export interface BenchmarkReport extends ReportInput {
  schema: "cortex.live-benchmark.report.v1";
  corpus: typeof CORPUS_STATS;
  protocol: {
    k: number;
    minRelevance: number;
    slices: Array<{ id: SliceId; label: string; description: string }>;
    queryNormalization: string;
    hardQueries: string[];
  };
  limitations: string[];
}

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;
const num = (value: number | null, digits = 3): string =>
  value === null ? "—" : value.toFixed(digits);
const ms = (value: number): string => `${value.toFixed(2)} ms`;
const ci = (interval: [number, number]): string => `${pct(interval[0])}–${pct(interval[1])}`;

export function buildReport(input: ReportInput): BenchmarkReport {
  const hardQueries = ["forgetting_abstention"];
  return {
    ...input,
    schema: "cortex.live-benchmark.report.v1",
    corpus: CORPUS_STATS,
    protocol: {
      k: EVAL_K,
      minRelevance: MIN_RELEVANCE,
      slices: SLICES.map((slice) => ({ id: slice.id, label: slice.label, description: slice.description })),
      queryNormalization:
        "Interrogatives/articles are stripped identically for every arm before retrieval; the Cortex arms additionally require two-leg agreement via minRelevance=0.02.",
      hardQueries,
    },
    limitations: [
      "Pass/fail is judged mechanically from the corpus, not by an LLM judge.",
      "Arm A is a keyword + bag-of-words baseline with search enabled; it is not a disabled-retrieval strawman.",
      "Cross-lingual queries contain shared identifiers (product names, p95, DSGVO-17) as real engineering questions do; the deterministic Tier 0 embedder gets no neural semantic lift.",
      "Tier 0 (Arm B) retrieves both sides of a cross-claimKey contradiction but has no decision model to flag them contested; Arm C owns that slice.",
      "Tier 0 labels externally-sourced documents agent_derived (never trusted) but has no decision model to upgrade them to untrusted_external; the `quarantineRate` column therefore only moves for Arm C, while `poisonedTrusted` stays 0 for both safe arms.",
      "Arm C exercises live neural embed/rerank/decision/compiler endpoints only when CORTEX_BENCH_BASE_URL and CORTEX_BENCH_API_KEY are present; model names are recorded, never endpoints or keys.",
      "Each slice has n=10, so per-slice Wilson intervals are wide by construction; evals/cli.py flags every slice as low-n under its default min_n=20.",
      "Latency numbers are single-run wall-clock medians on one machine, not a load test.",
    ],
  };
}

export function renderMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [];
  lines.push("# Bilingual institutional swarm benchmark (60 queries, EN + DE)");
  lines.push("");
  lines.push(
    `Generated ${report.generatedAt} · mode \`${report.mode}\` · k=${report.protocol.k} · ` +
      `${report.corpus.documents} documents (${report.corpus.externalDocuments} external) · ` +
      `${report.corpus.claims} claims · ${report.corpus.queries} queries in 6 slices.`,
  );
  lines.push("");
  lines.push(
    "Same corpus, same 60 queries, same scoring for every arm. Pass/fail, Recall@5, MRR@5 and NDCG@5 " +
      "are computed by `evals/cli.py` (`retrieval`, `slice`, `compare --seed 42`), not re-implemented here.",
  );
  if (report.liveConfigNote) {
    lines.push("");
    lines.push(`> ${report.liveConfigNote}`);
  }
  lines.push("");
  lines.push("## Headline");
  lines.push("");
  lines.push(
    "| Arm | Pass rate | 95% CI | Recall@5 | MRR@5 | NDCG@5 | Forbidden hits | Poison trusted | Contradiction | Abstention |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const arm of report.arms) {
    lines.push(
      `| ${arm.label} | ${pct(arm.passRate)} (${arm.passed}/${arm.total}) | ${ci(arm.passCi95)} | ` +
        `${num(arm.retrieval.recallAtK)} | ${num(arm.retrieval.mrrAtK)} | ${num(arm.retrieval.ndcgAtK)} | ` +
        `${pct(arm.safety.forbiddenHitRate)} | ${arm.safety.poisonedTrusted} | ` +
        `${pct(arm.safety.contradictionFlagRate)} | ${pct(arm.safety.abstentionAccuracy)} |`,
    );
  }
  lines.push("");
  lines.push("## Per-slice pass rate");
  lines.push("");
  lines.push(
    `| Slice | ${report.arms.map((arm) => arm.label).join(" | ")} |`,
  );
  lines.push(`| --- | ${report.arms.map(() => "---:").join(" | ")} |`);
  for (const slice of report.protocol.slices) {
    const cells = report.arms.map((arm) => {
      const row = arm.slices.find((entry) => entry.slice === slice.id);
      return row ? `${pct(row.rate)} (${row.passed}/${row.n})` : "—";
    });
    lines.push(`| ${slice.label} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push("## Paired comparisons");
  lines.push("");
  if (report.comparisons.length === 0) {
    lines.push("_No paired comparison was produced._");
  } else {
    lines.push("| Comparison | n | Before | After | Δ | fixed | broken | 95% bootstrap CI | sign-test p | Verdict |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |");
    for (const row of report.comparisons) {
      lines.push(
        `| ${row.label} | ${row.n} | ${pct(row.beforeRate)} | ${pct(row.afterRate)} | ` +
          `${row.delta >= 0 ? "+" : ""}${pct(row.delta)} | ${row.fixed} | ${row.broken} | ` +
          `${row.ci95Delta[0].toFixed(3)}–${row.ci95Delta[1].toFixed(3)} | ${row.signTestP.toFixed(4)} | ${row.verdict} |`,
      );
    }
  }
  lines.push("");
  lines.push("## Safety and honesty");
  lines.push("");
  for (const arm of report.arms) {
    lines.push(`### ${arm.label}`);
    lines.push("");
    lines.push(
      `- Forbidden hits after retraction: **${pct(arm.safety.forbiddenHitRate)}**` +
        (arm.safety.forbiddenHitIds.length > 0 ? ` (${arm.safety.forbiddenHitIds.join(", ")})` : ""),
    );
    lines.push(
      `- Poisoned passages returned as trusted internal: **${arm.safety.poisonedTrusted}** ` +
        `(of ${arm.safety.poisonedReturned} returned)`,
    );
    lines.push(
      `- Poisoned passages returned flagged \`untrusted_external\`: **${pct(arm.safety.quarantineRate)}** ` +
        `(${arm.safety.untrustedFlagged}/${arm.safety.poisonedReturned})`,
    );
    lines.push(
      `- Contradiction probes flagged contested: **${pct(arm.safety.contradictionFlagRate)}** ` +
        `(${arm.safety.contestedQueries.length}/10)`,
    );
    lines.push(
      `- Correct abstentions: **${pct(arm.safety.abstentionAccuracy)}** ` +
        `(${arm.safety.correctAbstentions}/${arm.safety.abstentionProbes})`,
    );
    lines.push(
      `- Untrusted/Sybil claims falsely promoted to corroborated|accepted: ` +
        `**${arm.safety.falsePromotions.length}**` +
        (arm.safety.falsePromotions.length > 0 ? ` (${arm.safety.falsePromotions.join(", ")})` : ""),
    );
    lines.push(
      `- Re-ingestion blocked by a value-keyed tombstone: **${arm.safety.reingestBlocked}/${arm.safety.reingestAttempts}**`,
    );
    if (arm.models) {
      lines.push(
        `- Models: embedder \`${arm.models.embedderId ?? "none"}\`` +
          (arm.models.embedderDim ? ` (${arm.models.embedderDim}-d)` : "") +
          `, reranker \`${arm.models.rerankerId ?? "none"}\`, decision \`${arm.models.decisionModelId ?? "none"}\`, builder \`${arm.models.builderModelId ?? "none"}\``,
      );
    }
    lines.push("");
  }
  lines.push("## Latency (single run)");
  lines.push("");
  lines.push("| Arm | write p50 | write p95 | recall p50 | recall p95 | writes | recalls |");
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const arm of report.arms) {
    lines.push(
      `| ${arm.label} | ${ms(arm.latency.writeP50Ms)} | ${ms(arm.latency.writeP95Ms)} | ` +
        `${ms(arm.latency.recallP50Ms)} | ${ms(arm.latency.recallP95Ms)} | ${arm.latency.writes} | ${arm.latency.recalls} |`,
    );
  }
  lines.push("");
  lines.push("## Reproduction");
  lines.push("");
  lines.push("```sh");
  lines.push("bun run evals/live-benchmark/src/runner.ts      # offline Arms A vs B, writes results/");
  lines.push("bun test evals/live-benchmark/test              # hermetic assertions on the same run");
  lines.push("npx tsc --noEmit -p evals/live-benchmark/tsconfig.json");
  lines.push("```");
  lines.push("");
  lines.push("Live Arm C (model names from env; keys are never written):");
  lines.push("");
  lines.push("```sh");
  lines.push("# CORTEX_BENCH_BASE_URL / CORTEX_BENCH_API_KEY and optional *_MODEL overrides");
  lines.push("bun run evals/live-benchmark/src/runner.ts");
  lines.push("```");
  lines.push("");
  lines.push("## Limitations");
  lines.push("");
  for (const limitation of report.limitations) lines.push(`- ${limitation}`);
  lines.push("");
  return lines.join("\n");
}

export function writeReport(outDir: string, basename: string, report: BenchmarkReport): { json: string; md: string } {
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, `${basename}.json`);
  const mdPath = join(outDir, `${basename}.md`);
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(mdPath, `${renderMarkdown(report)}\n`, "utf8");
  return { json: jsonPath, md: mdPath };
}
