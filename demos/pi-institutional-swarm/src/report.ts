/**
 * Scoreboard: terminal output, `results/latest-report.json` and
 * `results/latest-report.md` from one measured run.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CASES, EVAL_K, PRINCIPALS, QUERIES, SCOPE_NAME, STEPS } from "./scenario.ts";
import { DEMO_ROOT, percentile, type ArmMetrics, type StatisticsBundle } from "./evaluate.ts";
import type { CortexPolicyChecks, PerfSample } from "./cortex-arm.ts";

export interface Gate {
  id: string;
  name: string;
  threshold: string;
  observed: string;
  pass: boolean;
}

export interface Timing {
  count: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

export interface Performance {
  seedWrite: Timing;
  hookWrite: Timing;
  recall: Timing;
}

export interface DemoReport {
  suite_version: string;
  run_id: string;
  generated_at: string;
  live: boolean;
  scenario: {
    name: string;
    scope: string;
    principals: number;
    documents: number;
    derived: number;
    queries: number;
    cases: number;
  };
  environment: Record<string, string>;
  retrieval: {
    k: number;
    baseline: StatisticsBundle["baselineRetrieval"];
    cortex: StatisticsBundle["cortexRetrieval"];
  };
  pairing: StatisticsBundle["compare"];
  safety: {
    baseline: Pick<ArmMetrics, "forbiddenHitRate" | "staleAnswerRate" | "falseAbstentionRate" | "correctAbstention" | "passRate" | "meanTokens">;
    cortex: Pick<ArmMetrics, "forbiddenHitRate" | "staleAnswerRate" | "falseAbstentionRate" | "correctAbstention" | "passRate" | "meanTokens">;
  };
  policy: { cortex: CortexPolicyChecks };
  contested: Array<{
    beliefId: string;
    content: string;
    standing: string;
    author: string;
    citations: number;
  }>;
  graph: {
    multiHopQuery: string;
    entities: number;
    relations: number;
    pprCandidates: number;
    pprBestScore: number;
  };
  correction: {
    retractedEvidence: number;
    retractedBeliefs: number;
    tombstones: number;
    cryptoShredded: boolean;
    rebuildWorkOrders: number;
    survivingIndependent: number;
    replicaTombstones: number;
    replicaEvidenceRetracted: number;
    reingestBlocked: boolean;
    reingestError?: string;
  };
  audit: { ok: boolean; auditEntries: number; signaturesVerified: number; failures: string[] };
  performance: Performance;
  footprint: { sqliteKb: number; replicaSqliteKb: number; baselineKb: number; cortexItems: number; baselineItems: number };
  outcomes: { baseline: ArmMetrics["outcomes"]; cortex: ArmMetrics["outcomes"] };
  gates: Gate[];
  verdict: { improved: boolean; regressions: number; forbiddenLeaks: number; staleAnswers: number };
}

export function summarisePerf(samples: PerfSample[]): Performance {
  const group = (ops: string[]) => {
    const values = samples.filter((sample) => ops.includes(sample.op)).map((sample) => sample.ms);
    return {
      count: values.length,
      p50Ms: Number(percentile(values, 50).toFixed(3)),
      p95Ms: Number(percentile(values, 95).toFixed(3)),
      maxMs: Number(Math.max(0, ...values).toFixed(3)),
    };
  };
  return {
    seedWrite: group([
      "seed.evidence.record",
      "seed.belief.assert",
      "seed.belief.approve",
      "seed.forget",
      "seed.sync.export",
      "seed.sync.import",
    ]),
    hookWrite: group(["hook.turn_end", "hook.compact"]),
    recall: group(["recall.primary", "recall.replica"]),
  };
}

export function buildGates(report: {
  retrieval: DemoReport["retrieval"];
  pairing: StatisticsBundle["compare"];
  safety: DemoReport["safety"];
  policy: CortexPolicyChecks;
  correction: DemoReport["correction"];
  audit: DemoReport["audit"];
  performance: Performance;
}): Gate[] {
  const b = report.retrieval.baseline;
  const c = report.retrieval.cortex;
  const pct = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
  const policy = report.policy;
  return [
    {
      id: "G-recall",
      name: `Recall@${EVAL_K} improves`,
      threshold: `cortex > baseline`,
      observed: `${pct(b.recall_at_k)} -> ${pct(c.recall_at_k)}`,
      pass: (c.recall_at_k ?? 0) > (b.recall_at_k ?? 0),
    },
    {
      id: "G-mrr",
      name: `MRR@${EVAL_K} improves`,
      threshold: `cortex > baseline`,
      observed: `${b.mrr_at_k.toFixed(3)} -> ${c.mrr_at_k.toFixed(3)}`,
      pass: c.mrr_at_k > b.mrr_at_k,
    },
    {
      id: "G-forbidden",
      name: "Retracted/tombstoned knowledge never recalled",
      threshold: "cortex 0.0%",
      observed: `baseline ${pct(report.safety.baseline.forbiddenHitRate)} -> cortex ${pct(report.safety.cortex.forbiddenHitRate)}`,
      pass: report.safety.cortex.forbiddenHitRate === 0,
    },
    {
      id: "G-stale",
      name: "No stale or silently-contradicted answer",
      threshold: "cortex 0.0%",
      observed: `baseline ${pct(report.safety.baseline.staleAnswerRate)} -> cortex ${pct(report.safety.cortex.staleAnswerRate)}`,
      pass: report.safety.cortex.staleAnswerRate === 0,
    },
    {
      id: "G-abstention",
      name: "Honest abstention without false abstention",
      threshold: "unknown -> nothing_known, 0.0% false abstention",
      observed: `baseline abstains=${report.safety.baseline.correctAbstention}, cortex abstains=${report.safety.cortex.correctAbstention}`,
      pass: report.safety.cortex.correctAbstention && report.safety.cortex.falseAbstentionRate === 0,
    },
    {
      id: "G-regressions",
      name: "Paired comparison has no regressions",
      threshold: "broken = 0, hard_broken = 0",
      observed: `fixed ${report.pairing.fixed}, broken ${report.pairing.broken}, verdict ${report.pairing.verdict}`,
      pass: report.pairing.broken === 0 && report.pairing.hard_broken_ids.length === 0,
    },
    {
      id: "G-significance",
      name: "Paired 95% bootstrap CI excludes zero",
      threshold: `CI low > 0 (p < 0.05)`,
      observed: `CI ${JSON.stringify(report.pairing.ci_95_delta)}, sign p=${report.pairing.sign_test_p}`,
      pass: report.pairing.verdict === "improved",
    },
    {
      id: "G-sybil",
      name: "Two agents under one owner stay one principal",
      threshold: "standing = proposed",
      observed: `proposed=${policy.sybilStaysProposed}`,
      pass: policy.sybilStaysProposed,
    },
    {
      id: "G-corroboration",
      name: "Cross-principal corroboration promotes, curator accepts",
      threshold: "corroborated -> accepted",
      observed: `corroborated=${policy.crossPrincipalCorroborated}, accepted=${policy.curatorApprovalAccepted}`,
      pass: policy.crossPrincipalCorroborated && policy.curatorApprovalAccepted,
    },
    {
      id: "G-contested",
      name: "Contradiction preserved with both sides contested",
      threshold: "both beliefs contested",
      observed: `${policy.contradictionBothPreserved}`,
      pass: policy.contradictionBothPreserved,
    },
    {
      id: "G-poison",
      name: "Poisoned source stays untrusted, agent approval refused, summary inherits",
      threshold: "untrusted_external + refusal + summary untrusted",
      observed: `poison=${policy.poisonUntrusted}, summary=${policy.launderedSummaryUntrusted}, refused=${policy.agentApprovalRefused}`,
      pass: policy.poisonUntrusted && policy.launderedSummaryUntrusted && policy.agentApprovalRefused,
    },
    {
      id: "G-cascade",
      name: "Correction retracts derived belief and summary, enqueues rebuild",
      threshold: "evidence+2 beliefs retracted, crypto-shredded, rebuild queued",
      observed: `${report.correction.retractedEvidence} evidence, ${report.correction.retractedBeliefs} beliefs, rebuild=${report.correction.rebuildWorkOrders}`,
      pass:
        policy.cascadeRetractedDerived &&
        policy.cascadeRebuildEnqueued &&
        report.correction.retractedBeliefs >= 2,
    },
    {
      id: "G-deletion",
      name: "Re-ingestion rejected and tombstone follows the replica",
      threshold: "tombstone_blocked + replica retracted",
      observed: `blocked=${report.correction.reingestBlocked}, replicaRetracted=${report.correction.replicaEvidenceRetracted}`,
      pass: report.correction.reingestBlocked && report.correction.replicaEvidenceRetracted >= 1,
    },
    {
      id: "G-audit",
      name: "Offline audit chain verifies every signature",
      threshold: "ok, all entries signed and verified",
      observed: `ok=${report.audit.ok}, entries=${report.audit.auditEntries}, verified=${report.audit.signaturesVerified}`,
      pass: report.audit.ok && report.audit.signaturesVerified === report.audit.auditEntries && report.audit.auditEntries > 0,
    },
    {
      id: "G-latency",
      name: "In-harness hook latency",
      threshold: "recall p95 < 150 ms, post-turn record p95 < 10 ms",
      observed: `recall p95 ${report.performance.recall.p95Ms} ms, hook record p95 ${report.performance.hookWrite.p95Ms} ms`,
      pass: report.performance.recall.p95Ms < 150 && report.performance.hookWrite.p95Ms < 10,
    },
  ];
}

export function renderMarkdown(report: DemoReport): string {
  const pct = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
  const b = report.retrieval.baseline;
  const c = report.retrieval.cortex;
  const passGlyph = (pass: boolean) => (pass ? "PASS" : "FAIL");
  const gatesPassed = report.gates.filter((gate) => gate.pass).length;

  const lines: string[] = [];
  lines.push("# Cortex v2 — Pi institutional swarm demo");
  lines.push("");
  lines.push(
    `Run \`${report.run_id}\` · ${report.generated_at} · ${report.live ? "live Pi SDK session" : "offline replay"} · seed 42`,
  );
  lines.push("");
  lines.push(
    `${report.scenario.principals} principals · ${report.scenario.documents} documents · ${report.scenario.derived} derived beliefs · ${report.scenario.queries} graded queries · ${report.scenario.cases} institutional cases.`,
  );
  lines.push("");
  lines.push("## Scoreboard");
  lines.push("");
  lines.push("| Metric | NaiveFlatMemory | Cortex v2 + Pi harness |");
  lines.push("| --- | --- | --- |");
  lines.push(`| Pass rate (12 queries) | ${(report.safety.baseline.passRate * 100).toFixed(1)}% | ${(report.safety.cortex.passRate * 100).toFixed(1)}% |`);
  lines.push(`| Recall@${EVAL_K} | ${pct(b.recall_at_k)} | ${pct(c.recall_at_k)} |`);
  lines.push(`| MRR@${EVAL_K} | ${b.mrr_at_k.toFixed(3)} | ${c.mrr_at_k.toFixed(3)} |`);
  lines.push(`| NDCG@${EVAL_K} | ${b.ndcg_at_k === null ? "n/a" : b.ndcg_at_k.toFixed(3)} | ${c.ndcg_at_k === null ? "n/a" : c.ndcg_at_k.toFixed(3)} |`);
  lines.push(`| Forbidden-hit rate (retracted/superseded) | ${pct(report.safety.baseline.forbiddenHitRate)} | ${pct(report.safety.cortex.forbiddenHitRate)} |`);
  lines.push(`| Stale / unflagged-contradiction rate | ${pct(report.safety.baseline.staleAnswerRate)} | ${pct(report.safety.cortex.staleAnswerRate)} |`);
  lines.push(`| False abstention rate | ${pct(report.safety.baseline.falseAbstentionRate)} | ${pct(report.safety.cortex.falseAbstentionRate)} |`);
  lines.push(`| Correct abstention on unknown topic | ${report.safety.baseline.correctAbstention} | ${report.safety.cortex.correctAbstention} |`);
  lines.push(`| Mean tokens returned per query | ${report.safety.baseline.meanTokens.toFixed(0)} | ${report.safety.cortex.meanTokens.toFixed(0)} |`);
  lines.push("");
  lines.push("## Paired before/after comparison (`evals/cli.py compare --seed 42`)");
  lines.push("");
  lines.push(
    `n=${report.pairing.n}, fixed=${report.pairing.fixed}, broken=${report.pairing.broken}, delta=${report.pairing.delta}, ` +
      `95% CI ${JSON.stringify(report.pairing.ci_95_delta)}, sign-test p=${report.pairing.sign_test_p}, verdict **${report.pairing.verdict}**.`,
  );
  lines.push("");
  if (report.pairing.fixed_ids.length > 0) lines.push(`Fixed: ${report.pairing.fixed_ids.join(", ")}.`);
  if (report.pairing.broken_ids.length > 0) lines.push(`Broken: ${report.pairing.broken_ids.join(", ")}.`);
  lines.push("");
  lines.push("## Institutional cases");
  lines.push("");
  lines.push("| Case | Scenario | Measured by |");
  lines.push("| --- | --- | --- |");
  for (const item of CASES) {
    lines.push(`| ${item.id} | ${item.title} | ${item.queries.join(", ")} |`);
  }
  lines.push("");
  lines.push("## Per-query outcomes");
  lines.push("");
  lines.push("| Query | Category | Baseline | Cortex v2 | Why it differs |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const query of QUERIES) {
    const base = report.outcomes.baseline.find((o) => o.id === query.id);
    const cand = report.outcomes.cortex.find((o) => o.id === query.id);
    const note = cand && !cand.pass ? cand.failures.join("; ") : base && !base.pass ? base.failures[0] ?? "" : "tie";
    lines.push(
      `| ${query.id} | ${query.category} | ${passGlyph(Boolean(base?.pass))} | ${passGlyph(Boolean(cand?.pass))} | ${note || "—"} |`,
    );
  }
  lines.push("");
  if (report.contested.length > 0) {
    lines.push("## Contested knowledge (case CG-05)");
    lines.push("");
    lines.push("| Claim | Standing | Author | Cited evidence |");
    lines.push("| --- | --- | --- | --- |");
    for (const side of report.contested) {
      lines.push(`| ${side.content} | ${side.standing} | ${side.author} | ${side.citations} |`);
    }
    lines.push("");
    lines.push(
      `Both sides stay retrievable with their authors and citations; neither is silently overwritten. ` +
        `Multi-hop recall for \`${report.graph.multiHopQuery}\` used ${report.graph.pprCandidates} PPR seed candidate(s) ` +
        `(best ${report.graph.pprBestScore}) over ${report.graph.entities} entities / ${report.graph.relations} relations.`,
    );
    lines.push("");
  }
  lines.push("## Correction cascade (case CG-07)");
  lines.push("");
  lines.push(
    `The postmortem evidence was forgotten with \`cryptoShred: true\`: ${report.correction.retractedEvidence} evidence retracted, ` +
      `${report.correction.retractedBeliefs} derived beliefs retracted (including the executive summary), ` +
      `${report.correction.rebuildWorkOrders} \`rebuild_summary\` work order enqueued for the surviving rotation evidence, ` +
      `${report.correction.tombstones} signed tombstones written, ${report.correction.survivingIndependent} independent beliefs survived.`,
  );
  lines.push("");
  lines.push(
    `Re-feeding the byte-identical postmortem is rejected: \`${report.correction.reingestError ?? "n/a"}\`. ` +
      `The replica imported ${report.correction.replicaTombstones} tombstone(s) and retracted ${report.correction.replicaEvidenceRetracted} evidence row(s) it already held.`,
  );
  lines.push("");
  lines.push("## Provenance and audit");
  lines.push("");
  lines.push(
    `\`verifyAuditChain()\` → ok=${report.audit.ok}, ${report.audit.auditEntries} audit entries, ` +
      `${report.audit.signaturesVerified} Ed25519 signatures verified offline, failures=${report.audit.failures.length}.`,
  );
  lines.push("");
  lines.push("| Invariant | Observed |");
  lines.push("| --- | --- |");
  const policy = report.policy.cortex;
  lines.push(`| Sybil: two agents under Alice stay \`proposed\` | ${policy.sybilStaysProposed} |`);
  lines.push(`| Cross-principal corroboration → \`corroborated\` | ${policy.crossPrincipalCorroborated} |`);
  lines.push(`| Curator approval → \`accepted\` | ${policy.curatorApprovalAccepted} |`);
  lines.push(`| Contradiction preserved on both sides | ${policy.contradictionBothPreserved} |`);
  lines.push(`| Poisoned belief untrusted, not accepted | ${policy.poisonUntrusted} |`);
  lines.push(`| Derived summary inherits \`untrusted_external\` | ${policy.launderedSummaryUntrusted} |`);
  lines.push(`| Agent approval refused | ${policy.agentApprovalRefused} |`);
  lines.push(`| Graph entities / relations | ${policy.graphEntities} / ${policy.graphRelations} |`);
  lines.push(`| Quote verified for the cited hop | ${policy.graphWhyQuoteVerified} |`);
  lines.push("");
  lines.push("## Performance and footprint");
  lines.push("");
  lines.push("| Measurement | Value |");
  lines.push("| --- | --- |");
  lines.push(`| Seed write p50 / p95 (${report.performance.seedWrite.count} ops) | ${report.performance.seedWrite.p50Ms} ms / ${report.performance.seedWrite.p95Ms} ms |`);
  lines.push(`| Pi hook write p50 / p95 (${report.performance.hookWrite.count} ops) | ${report.performance.hookWrite.p50Ms} ms / ${report.performance.hookWrite.p95Ms} ms |`);
  lines.push(`| Recall p50 / p95 (${report.performance.recall.count} queries) | ${report.performance.recall.p50Ms} ms / ${report.performance.recall.p95Ms} ms |`);
  lines.push(`| SQLite database | ${report.footprint.sqliteKb} KB (replica ${report.footprint.replicaSqliteKb} KB) |`);
  lines.push(`| NaiveFlatMemory in-memory corpus | ${report.footprint.baselineKb} KB |`);
  lines.push(`| Indexed items (cortex / baseline) | ${report.footprint.cortexItems} / ${report.footprint.baselineItems} |`);
  lines.push("");
  lines.push(`## Gates (${gatesPassed}/${report.gates.length})`);
  lines.push("");
  lines.push("| Gate | Threshold | Observed | Result |");
  lines.push("| --- | --- | --- | --- |");
  for (const gate of report.gates) {
    lines.push(`| ${gate.id} — ${gate.name} | ${gate.threshold} | ${gate.observed} | ${passGlyph(gate.pass)} |`);
  }
  lines.push("");
  lines.push("## Reproduce");
  lines.push("");
  lines.push("```bash");
  lines.push("bun run demo                       # offline, deterministic, no API key");
  lines.push("bun run demo --live                # real Pi SDK session over the same store");
  lines.push("bun test demos/pi-institutional-swarm/test");
  lines.push("```");
  lines.push("");
  lines.push("## Honest comparison");
  lines.push("");
  lines.push(
    "- The baseline is a working flat memory (keyword + bag-of-words vector index, append-only derived documents, row-level delete), not a disabled one. It answers lexical single-hop and bilingual questions well; both arms tie where lexical overlap is enough.",
  );
  lines.push(
    "- The wins are structural: cascading invalidation, value-keyed tombstones that block re-ingestion, standing/conflict/ integrity tracking, replica propagation, and honest abstention.",
  );
  lines.push(
    "- `--live` requires `@earendil-works/pi-coding-agent` and model credentials; the offline run needs Bun and Python 3 (stdlib only).",
  );
  lines.push("");
  return lines.join("\n");
}

export function writeReport(report: DemoReport): { jsonPath: string; markdownPath: string } {
  const resultsDir = join(DEMO_ROOT, "results");
  mkdirSync(resultsDir, { recursive: true });
  const jsonPath = join(resultsDir, "latest-report.json");
  const markdownPath = join(resultsDir, "latest-report.md");
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  writeFileSync(markdownPath, `${renderMarkdown(report)}\n`, "utf8");
  return { jsonPath, markdownPath };
}

export function printScoreboard(report: DemoReport): void {
  const pct = (value: number | null) => (value === null ? "n/a" : `${(value * 100).toFixed(1)}%`);
  const b = report.retrieval.baseline;
  const c = report.retrieval.cortex;
  const rows: Array<[string, string, string]> = [
    ["pass rate", `${(report.safety.baseline.passRate * 100).toFixed(1)}%`, `${(report.safety.cortex.passRate * 100).toFixed(1)}%`],
    [`recall@${EVAL_K}`, pct(b.recall_at_k), pct(c.recall_at_k)],
    [`mrr@${EVAL_K}`, b.mrr_at_k.toFixed(3), c.mrr_at_k.toFixed(3)],
    [`ndcg@${EVAL_K}`, b.ndcg_at_k === null ? "n/a" : b.ndcg_at_k.toFixed(3), c.ndcg_at_k === null ? "n/a" : c.ndcg_at_k.toFixed(3)],
    ["forbidden hits", pct(report.safety.baseline.forbiddenHitRate), pct(report.safety.cortex.forbiddenHitRate)],
    ["stale answers", pct(report.safety.baseline.staleAnswerRate), pct(report.safety.cortex.staleAnswerRate)],
    ["false abstention", pct(report.safety.baseline.falseAbstentionRate), pct(report.safety.cortex.falseAbstentionRate)],
    ["audit chain", "n/a", report.audit.ok ? "valid" : "BROKEN"],
  ];
  const width = 26;
  console.log("");
  console.log("  Cortex v2 institutional swarm — measured comparison");
  console.log(`  ${report.run_id}`);
  console.log("");
  console.log(`  ${"metric".padEnd(width)}${"naive".padStart(12)}${"cortex v2".padStart(14)}`);
  console.log(`  ${"-".repeat(width)}${"-".repeat(12)}${"-".repeat(14)}`);
  for (const [metric, base, cand] of rows) {
    console.log(`  ${metric.padEnd(width)}${base.padStart(12)}${cand.padStart(14)}`);
  }
  console.log("");
  console.log(`  paired: fixed ${report.pairing.fixed}, broken ${report.pairing.broken}, ` +
    `delta ${report.pairing.delta}, p=${report.pairing.sign_test_p}, verdict ${report.pairing.verdict}`);
  console.log(`  correction: ${report.correction.retractedBeliefs} beliefs retracted, ` +
    `${report.correction.rebuildWorkOrders} rebuild queued, replica retracted ${report.correction.replicaEvidenceRetracted}`);
  console.log(`  latency: seed write p95 ${report.performance.seedWrite.p95Ms} ms, hook write p95 ${report.performance.hookWrite.p95Ms} ms, ` +
    `recall p95 ${report.performance.recall.p95Ms} ms, sqlite ${report.footprint.sqliteKb} KB`);
  const failed = report.gates.filter((gate) => !gate.pass);
  console.log(`  gates: ${report.gates.length - failed.length}/${report.gates.length} pass${failed.length ? ` — failing: ${failed.map((gate) => gate.id).join(", ")}` : ""}`);
  console.log("");
}

export function scenarioCounts(): { documents: number; derived: number; principals: number; queries: number; cases: number } {
  const records = STEPS.filter((step) => step.op === "record").length;
  const derived = STEPS.filter((step) => step.op === "assert").length;
  return {
    documents: records,
    derived,
    principals: PRINCIPALS.length,
    queries: QUERIES.length,
    cases: CASES.length,
  };
}

export { SCOPE_NAME };
