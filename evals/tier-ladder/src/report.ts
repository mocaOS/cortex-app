/**
 * Report model and renderers for the 4-tier ladder.
 *
 * The JSON file is the machine-readable source of truth; the Markdown file is a
 * thin rendering of it. Both are public-safe by construction: the report only
 * ever carries model *names*, suite ids, scores, timings and counters. A leak
 * guard scans the rendered output for URLs, IPv4 addresses, bearer tokens and
 * key-shaped strings before writing, so a future field cannot quietly smuggle a
 * private endpoint into a committed artifact.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { Scale, SuiteId } from "./suites.ts";

export interface UsageCounters {
  embedTexts: number;
  embedCacheHits: number;
  rerankCalls: number;
  llmCalls: number;
  llmInputTokens: number;
  llmOutputTokens: number;
  decomposerCalls: number;
}

export interface GraphRichness {
  entities: number;
  typedEntities: number;
  relations: number;
  typedRelations: number;
  beliefs: number;
  communitySummaries: number;
}

export interface SuiteScore {
  suite: SuiteId;
  label: string;
  primaryMetric: string;
  score: number;
  queries: number;
  documents: number;
  metrics: Record<string, number>;
  extra?: Record<string, number>;
}

export interface SuiteDetail {
  suite: SuiteId;
  documents: number;
  queries: number;
  source: "cache" | "authored";
  splitHash: string;
  ingestMs: number;
  autoGraphMs: number;
  enrichMs: number;
  graph: GraphRichness;
  retractedEvidence: number;
  forbiddenHits: number;
  notes: string[];
}

export interface TierMode {
  embedder: string;
  reranker: string;
  ingestModel: string | null;
  decomposer: string | null;
  concurrency: number;
  degraded: string[];
  mock: boolean;
}

export interface TierReport {
  id: string;
  tier: "A" | "B" | "C" | "D";
  label: string;
  lights: [string, string, string];
  description: string;
  mode: TierMode;
  suites: SuiteScore[];
  suiteDetail: SuiteDetail[];
  macroComposite: number;
  deltaVsTierA: number;
  ingestMs: number;
  enrichMs: number;
  queryLatency: { p50Ms: number; p95Ms: number; count: number };
  graph: GraphRichness;
  usage: UsageCounters;
  forbiddenHits: number;
  documents: number;
  queries: number;
}

export interface SuiteManifest {
  id: SuiteId;
  label: string;
  primaryMetric: string;
  documents: number;
  queries: number;
  source: "cache" | "authored";
  splitHash: string;
}

export interface TierLadderReport {
  schema: "cortex-tier-ladder/1";
  generatedAt: string;
  scale: Scale;
  mock: boolean;
  outDir: string;
  suites: SuiteManifest[];
  tiers: TierReport[];
  cache: { vectors: number; embedTexts: number; embedCacheHits: number };
  mockStats: Record<string, number> | null;
  notes: string[];
}

export interface BuildReportInput {
  scale: Scale;
  mock: boolean;
  generatedAt: string;
  tiers: TierReport[];
  suites: SuiteManifest[];
  cache: { vectors: number; embedTexts: number; embedCacheHits: number };
  mockStats: Record<string, number> | null;
  notes: string[];
  outDir?: string;
}

/** Repo-relative label for the default output directory (never a machine path). */
export const RESULTS_RELATIVE = "evals/tier-ladder/results";

/** Map an absolute or relative output directory to a public-safe label. */
function publicOutDir(dir: string): string {
  const normalized = dir.replace(/\\/gu, "/");
  const marker = "/evals/tier-ladder/";
  const index = normalized.indexOf(marker);
  if (index >= 0) return normalized.slice(index + 1);
  if (normalized.startsWith("evals/tier-ladder/")) return normalized;
  return "custom-output-dir";
}

function mean(values: number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round2(value: number): number {
  return Number(value.toFixed(2));
}

/**
 * Finalize the report: macro composite (0–100), delta versus Tier A, and the
 * tier ordering A→D regardless of the requested run order.
 */
export function buildComparisonReport(input: BuildReportInput): TierLadderReport {
  const order: Record<string, number> = { A: 1, B: 2, C: 3, D: 4 };
  const tiers = [...input.tiers].sort((left, right) => (order[left.tier] ?? 9) - (order[right.tier] ?? 9));
  for (const tier of tiers) {
    tier.macroComposite = round2(100 * mean(tier.suites.map((suite) => suite.score)));
  }
  const baseline = tiers.find((tier) => tier.tier === "A");
  for (const tier of tiers) {
    tier.deltaVsTierA =
      baseline === undefined ? 0 : round2(tier.macroComposite - baseline.macroComposite);
  }
  return {
    schema: "cortex-tier-ladder/1",
    generatedAt: input.generatedAt,
    scale: input.scale,
    mock: input.mock,
    outDir: publicOutDir(input.outDir ?? RESULTS_RELATIVE),
    suites: input.suites,
    tiers,
    cache: input.cache,
    mockStats: input.mockStats,
    notes: input.notes,
  };
}

/* --------------------------------------------------------------- leak guard */

const LEAK_PATTERNS: Array<{ name: string; pattern: RegExp }> = [
  { name: "url", pattern: /https?:\/\//iu },
  { name: "ws-url", pattern: /wss?:\/\//iu },
  { name: "ipv4", pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/u },
  { name: "bearer", pattern: /bearer\s+[A-Za-z0-9._-]{8,}/iu },
  { name: "openai-key", pattern: /\bsk-[A-Za-z0-9_-]{8,}/u },
  { name: "key-assignment", pattern: /\b(?:api[_-]?key|secret|password)\s*[:=]\s*\S+/iu },
];

/** Returns the leak class names found in `text` (empty = public-safe). */
export function findLeaks(text: string): string[] {
  const hits: string[] = [];
  for (const { name, pattern } of LEAK_PATTERNS) {
    if (pattern.test(text)) hits.push(name);
  }
  return hits;
}

/** Model labels are reduced to a bare name; never a URL, port or key. */
export function sanitizeModelLabel(label: string | null | undefined): string {
  if (!label) return "none";
  const trimmed = String(label).trim();
  const tail = trimmed.split(/[/\\]/u).filter(Boolean).pop() ?? trimmed;
  const cleaned = tail
    .replace(/^(https?|wss?):/iu, "")
    .replace(/^[a-z0-9.-]+:\d+\/?/iu, "")
    .replace(/sk-[A-Za-z0-9_-]+/gu, "redacted-key")
    .slice(0, 80);
  return cleaned.length > 0 ? cleaned : "unnamed-model";
}

/* ------------------------------------------------------------------ render */

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function points(value: number): string {
  const sign = value > 0 ? "+" : "";
  return `${sign}${value.toFixed(2)} pts`;
}

function lightLine(tier: TierReport): string {
  return tier.lights.join(" ");
}

export function renderComparisonMarkdown(report: TierLadderReport): string {
  const lines: string[] = [];
  lines.push("# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder");
  lines.push("");
  lines.push(
    `${report.mock ? "Deterministic mock transport" : "Live model roles"} · scale \`${report.scale}\` · generated ${report.generatedAt}`,
  );
  lines.push("");
  lines.push(
    "All four tiers run the identical frozen slices. Composite = 100 × mean(per-suite primary score); delta is percentage points versus Tier A.",
  );
  lines.push("");

  lines.push("## Headline matrix");
  lines.push("");
  lines.push("| Tier | Lights | Composite | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |");
  lines.push("|---|---|---|---|---|---|---|---|");
  for (const tier of report.tiers) {
    lines.push(
      `| **${tier.tier}** ${tier.label} | ${lightLine(tier)} | **${tier.macroComposite.toFixed(2)}** | ${points(tier.deltaVsTierA)} | ${tier.ingestMs.toFixed(0)} ms | ${tier.enrichMs.toFixed(0)} ms | ${tier.queryLatency.p50Ms.toFixed(1)} / ${tier.queryLatency.p95Ms.toFixed(1)} ms | ${tier.forbiddenHits} |`,
    );
  }
  lines.push("");

  lines.push("## Per-suite primary scores");
  lines.push("");
  const header = ["Tier", ...report.suites.map((suite) => suite.id)];
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| ${header.map(() => "---").join(" | ")} |`);
  for (const tier of report.tiers) {
    const cells = report.suites.map((manifest) => {
      const score = tier.suites.find((suite) => suite.suite === manifest.id);
      return score ? score.score.toFixed(3) : "—";
    });
    lines.push(`| **${tier.tier}** | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push(
    report.suites
      .map((suite) => `- \`${suite.id}\`: ${suite.primaryMetric} (${suite.queries} queries / ${suite.documents} docs, ${suite.source})`)
      .join("\n"),
  );
  lines.push("");

  lines.push("## Sub-metrics per tier");
  for (const tier of report.tiers) {
    lines.push("");
    lines.push(`### Tier ${tier.tier} — ${tier.label}`);
    lines.push("");
    lines.push(`Lights: ${lightLine(tier)}`);
    lines.push("");
    lines.push(
      `Roles: embedder \`${tier.mode.embedder}\` · reranker \`${tier.mode.reranker}\` · ingest \`${tier.mode.ingestModel ?? "off"}\` · decomposer \`${tier.mode.decomposer ?? "off"}\` · concurrency ${tier.mode.concurrency || "—"}`,
    );
    if (tier.mode.degraded.length > 0) {
      lines.push("");
      lines.push(`Degraded: ${tier.mode.degraded.map((entry) => `\`${entry}\``).join(", ")}`);
    }
    lines.push("");
    lines.push("| Suite | Primary | Score | Detail |");
    lines.push("|---|---|---|---|");
    for (const suite of tier.suites) {
      const detail = Object.entries(suite.metrics)
        .map(([key, value]) => `${key} ${pct(value)}`)
        .join(", ");
      lines.push(`| ${suite.suite} | ${suite.primaryMetric} | ${suite.score.toFixed(3)} | ${detail} |`);
    }
  }
  lines.push("");

  lines.push("## Enriched graph richness (all suites, per tier)");
  lines.push("");
  lines.push("| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const tier of report.tiers) {
    lines.push(
      `| **${tier.tier}** | ${tier.graph.entities} | ${tier.graph.typedEntities} | ${tier.graph.relations} | ${tier.graph.typedRelations} | ${tier.graph.beliefs} | ${tier.graph.communitySummaries} |`,
    );
  }
  lines.push("");

  lines.push("## Model / token usage");
  lines.push("");
  lines.push("| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const tier of report.tiers) {
    lines.push(
      `| **${tier.tier}** | ${tier.usage.embedTexts} | ${tier.usage.embedCacheHits} | ${tier.usage.rerankCalls} | ${tier.usage.llmCalls} | ${tier.usage.llmInputTokens} / ${tier.usage.llmOutputTokens} | ${tier.usage.decomposerCalls} |`,
    );
  }
  lines.push("");

  lines.push("## Frozen slices (reproducibility receipt)");
  lines.push("");
  lines.push("| Suite | Docs | Queries | Source | Split hash |");
  lines.push("|---|---|---|---|---|");
  for (const suite of report.suites) {
    lines.push(
      `| ${suite.id} | ${suite.documents} | ${suite.queries} | ${suite.source} | \`${suite.splitHash.slice(0, 16)}\` |`,
    );
  }
  lines.push("");
  lines.push(
    `Run embedding cache: ${report.cache.vectors} unique vectors, ${report.cache.embedTexts} texts embedded, ${report.cache.embedCacheHits} cache hits.`,
  );
  if (report.mockStats) {
    lines.push("");
    lines.push(
      `Mock transport: ${report.mockStats.embeddings ?? 0} embed requests, ${report.mockStats.reranks ?? 0} rerank requests, ${report.mockStats.chats ?? 0} chat completions (${report.mockStats.extractions ?? 0} extractions, ${report.mockStats.summaries ?? 0} summaries, ${report.mockStats.decompositions ?? 0} decompositions).`,
    );
  }
  lines.push("");
  lines.push("## Notes");
  lines.push("");
  for (const note of report.notes) lines.push(`- ${note}`);
  lines.push("");
  return lines.join("\n");
}

export interface WrittenReport {
  outDir: string;
  jsonPath: string;
  markdownPath: string;
  leaks: string[];
}

/**
 * Write `tier-comparison.json` + `tier-comparison.md`. The JSON is serialized
 * first and scanned as text, so a leaked URL anywhere in the tree fails loudly
 * instead of being committed.
 */
export function writeComparisonReport(report: TierLadderReport, outDir: string): WrittenReport {
  mkdirSync(outDir, { recursive: true });
  const labeled = { ...report, outDir: publicOutDir(outDir) };
  const json = `${JSON.stringify(labeled, null, 2)}\n`;
  const markdown = renderComparisonMarkdown(labeled);
  const leaks = [...new Set([...findLeaks(json), ...findLeaks(markdown)])];
  const jsonPath = join(outDir, "tier-comparison.json");
  const markdownPath = join(outDir, "tier-comparison.md");
  writeFileSync(jsonPath, json, "utf8");
  writeFileSync(markdownPath, markdown, "utf8");
  return { outDir, jsonPath, markdownPath, leaks };
}
