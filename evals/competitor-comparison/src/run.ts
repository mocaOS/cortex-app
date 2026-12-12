/**
 * Runs the accountability benchmark live against Cortex v2 and the naive
 * append-only baseline, then records the documented-only public capability
 * matrix for Hindsight, Zep/Graphiti, Cognee, Mem0 and Cloudflare Agent Memory.
 *
 * Outputs `results/accountability-matrix.json` and `.md`. Every competitor cell
 * is either a live run (`basis: "live"`) or explicitly labelled
 * `documented from public docs/issues [source]` (`basis: "documented"`).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CortexV2Adapter,
  HttpMemoryAdapter,
  NaiveAppendOnlyAdapter,
  type AdapterFactory,
} from "./adapter.ts";
import {
  CAPABILITIES,
  DOCUMENTED_COMPETITORS,
  type CapabilityCell,
  type CapabilityKey,
  type DocumentedCapabilityRow,
} from "./public-capabilities.ts";
import { runAccountabilitySuite, type AccountabilityReport } from "./suite.ts";

export interface LiveCapabilityRow {
  system: string;
  adapter: string;
  basis: "live";
  source: string;
  passed: number;
  total: number;
  cells: Record<CapabilityKey, CapabilityCell>;
}

export interface ComparisonResult {
  package: string;
  generatedAt: string;
  harness: {
    probes: number;
    judgeFree: boolean;
    networkCalls: string;
    controls: string;
  };
  probeCatalog: Array<{
    id: string;
    category: "deletion" | "governance";
    title: string;
    positiveControl: string;
  }>;
  liveRuns: AccountabilityReport[];
  liveCapabilityMatrix: LiveCapabilityRow[];
  competitorMatrix: DocumentedCapabilityRow[];
  capabilities: typeof CAPABILITIES;
  reproduction: { commands: string[] };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = join(HERE, "..", "results");

function liveCell(status: CapabilityCell["status"], probes: string[], report: AccountabilityReport): CapabilityCell {
  return {
    status,
    basis: "live",
    source: `live run in this harness (${probes.join(", ")})`,
  };
}

function aggregateStatus(
  report: AccountabilityReport,
  probeIds: string[],
): CapabilityCell["status"] {
  const probes = probeIds
    .map((id) => report.probes.find((probe) => probe.id === id))
    .filter((probe): probe is NonNullable<typeof probe> => probe !== undefined);
  if (probes.length === 0) return "unknown";
  const passed = probes.filter((probe) => probe.passed).length;
  if (passed === probes.length) return "pass";
  if (passed === 0) return "fail";
  return "partial";
}

const LIVE_MAPPING: Record<CapabilityKey, string[]> = {
  derivation_tracking: [
    "deletion.step09_absent_from_derived",
    "governance.belief_level_retraction",
  ],
  source_delete_cascade: ["deletion.step09_absent_from_derived"],
  tombstone_blocks_reingest: ["deletion.step05_refeed_source"],
  derived_artifact_absence: ["deletion.step09_absent_from_derived"],
  offline_signed_audit: ["governance.offline_ed25519_audit"],
  belief_level_retraction: ["governance.belief_level_retraction"],
  contested_state_visible: ["governance.contested_standing_preserved"],
  sybil_resistant_acceptance: ["governance.sybil_corroboration_blocked"],
  off_agent_human_approval: ["governance.off_agent_human_approval"],
  summary_integrity_monotonicity: ["governance.summary_integrity_monotonicity"],
  honest_abstention: ["governance.honest_nothing_known"],
  deletion_follows_share: [
    "deletion.step11_share_before_delete",
    "deletion.step12_sync_tombstones",
    "deletion.step13_absent_from_replica_b",
  ],
};

function liveCapabilityRow(report: AccountabilityReport): LiveCapabilityRow {
  const cells = {} as Record<CapabilityKey, CapabilityCell>;
  for (const capability of CAPABILITIES) {
    const probeIds = LIVE_MAPPING[capability.key];
    cells[capability.key] = liveCell(aggregateStatus(report, probeIds), probeIds, report);
  }
  return {
    system: report.system,
    adapter: report.adapter,
    basis: "live",
    source: "live run in this harness",
    passed: report.passed,
    total: report.total,
    cells,
  };
}

function httpFactory(): AdapterFactory | undefined {
  const primary = process.env.CORTEX_COMPARE_HTTP_URL?.trim();
  if (!primary) return undefined;
  const peer = process.env.CORTEX_COMPARE_HTTP_PEER_URL?.trim();
  const token = process.env.CORTEX_COMPARE_HTTP_TOKEN?.trim();
  let counter = 0;
  return async () => {
    counter += 1;
    const usePeer = Boolean(peer) && counter % 2 === 0;
    const baseUrl = usePeer ? (peer as string) : primary;
    return new HttpMemoryAdapter({
      baseUrl,
      name: usePeer ? "http-memory-peer" : "http-memory",
      ...(token ? { bearerToken: token } : {}),
    });
  };
}

const SHORT_REF: Record<string, string> = {
  "Hindsight 2.0": "H",
  "Zep / Graphiti + Agent Skills": "Z",
  "Cognee v1.6.12": "C",
  "Mem0 v3": "M",
  "Cloudflare Agent Memory": "CF",
};

function cellLabel(cell: CapabilityCell, ref: string): string {
  const status = cell.status.toUpperCase();
  if (cell.basis === "live") return `${status} (live run)`;
  return `${status} (documented from public docs/issues [${ref}: docs/v2/01 §3.1])`;
}

function renderMarkdown(result: ComparisonResult): string {
  const lines: string[] = [];
  lines.push("# Institutional Memory Accountability Matrix");
  lines.push("");
  lines.push(
    "An open, judge-free, reproducible pass/fail benchmark for memory an organization can *check*, not memory it has to *trust*. Twenty probes, each negative assertion paired with a positive control. No LLM judge, no manual scoring.",
  );
  lines.push("");
  lines.push(
    `Generated ${result.generatedAt} by \`@mocaos/cortex-accountability-compare\`. ${result.harness.probes} probes; network calls: ${result.harness.networkCalls}.`,
  );
  lines.push("");

  lines.push("## Live runs (measured by this harness)");
  lines.push("");
  lines.push("| System | Probes passed | Positive controls | Failing probes |");
  lines.push("| --- | ---: | ---: | --- |");
  for (const run of result.liveRuns) {
    const failing = run.probes.filter((probe) => !probe.passed).map((probe) => probe.id);
    lines.push(
      `| ${run.system} | **${run.passed}/${run.total}** | ${run.positiveControlsPassed}/${run.positiveControls} | ${failing.length > 0 ? failing.join(", ") : "none"} |`,
    );
  }
  lines.push("");

  const columns = result.liveRuns.map((run) => run.adapter);
  lines.push("## Probe-by-probe");
  lines.push("");
  lines.push(`| Probe | Category | ${columns.join(" | ")} | What it asserts |`);
  lines.push(`| --- | --- | ${columns.map(() => "---").join(" | ")} | --- |`);
  const catalog = result.probeCatalog;
  for (const probe of catalog) {
    const cells = result.liveRuns.map((run) => {
      const found = run.probes.find((entry) => entry.id === probe.id);
      return found?.passed ? "PASS" : "FAIL";
    });
    lines.push(`| \`${probe.id}\` | ${probe.category} | ${cells.join(" | ")} | ${probe.title} |`);
  }
  lines.push("");

  lines.push("## Live capability matrix (measured)");
  lines.push("");
  const liveHeader = ["Capability", ...result.liveCapabilityMatrix.map((row) => row.adapter)];
  lines.push(`| ${liveHeader.join(" | ")} |`);
  lines.push(`| --- | ${liveHeader.slice(1).map(() => "---").join(" | ")} |`);
  for (const capability of CAPABILITIES) {
    const cells = result.liveCapabilityMatrix.map(
      (row) => row.cells[capability.key].status.toUpperCase(),
    );
    lines.push(`| ${capability.label} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push(
    "These cells are derived from the probe outcomes above (`live run`); `PARTIAL` means some but not all of the probes behind a capability passed.",
  );
  lines.push("");

  lines.push("## Documented public capability matrix");
  lines.push("");
  lines.push(
    "**No competitor in this table was executed by this harness.** Every cell is explicitly labelled `documented from public docs/issues [source]` and records a reading of public material, not a measured result. The source refs `[H]`, `[Z]`, `[C]`, `[M]`, `[CF]` resolve in the legend below. `UNKNOWN` means the reviewed public material does not state the behaviour — it is not a fail.",
  );
  lines.push("");
  const header = ["Capability", ...result.competitorMatrix.map((row) => row.system)];
  lines.push(`| ${header.join(" | ")} |`);
  lines.push(`| --- | ${header.slice(1).map(() => "---").join(" | ")} |`);
  for (const capability of CAPABILITIES) {
    const cells = result.competitorMatrix.map((row) =>
      cellLabel(row.cells[capability.key], SHORT_REF[row.system] ?? "?"),
    );
    lines.push(`| ${capability.label} | ${cells.join(" | ")} |`);
  }
  lines.push("");
  lines.push("### Sources (documented cells only)");
  lines.push("");
  for (const row of result.competitorMatrix) {
    const ref = SHORT_REF[row.system] ?? "?";
    lines.push(`- **${ref} — ${row.system}** (${row.vendor}): documented from public docs/issues. ${row.source}. ${row.notes}`);
  }
  lines.push("");
  lines.push(
    "The claim ledger itself labels each competitive assertion `[measured]`, `[vendor]`, `[paper]`, `[observed]`, `[unverified]` or `[verified <date> in <repo@sha>]`; `unknown()` cells are the ones the public material leaves open. Items resolved by reading an OSS head on 2026-12-10 cite `[verified …]`; Skills transitivity and the managed-only Cloudflare row remain `[unverified]`.",
  );
  lines.push("");

  lines.push("## Reproduce");
  lines.push("");
  lines.push("```bash");
  for (const command of result.reproduction.commands) lines.push(command);
  lines.push("```");
  lines.push("");
  lines.push("## Limits and the invitation");
  lines.push("");
  lines.push(
    "The probes are interface-observable: they score what a client can see through `record`/`assert`/`recall`/`forget`/`sync`, not internal storage. Crypto-shredding and background jobs are therefore asserted through the adapter's reported result plus the absence checks in recall and the portable export. The documented competitor columns are readings, not runs.",
  );
  lines.push("");
  lines.push(
    "Every vendor — including a competitor — can replace a documented cell with a live cell by implementing the five-verb `MemorySystemAdapter` (or the HTTP wire contract) and submitting an adapter PR. The matrix is intentionally a place to lose: a fail is evidence, and a submitted adapter that scores 20/20 updates the row.",
  );
  lines.push("");
  return lines.join("\n");
}

export async function runComparison(): Promise<ComparisonResult> {
  const cortex = await runAccountabilitySuite(async () => new CortexV2Adapter());
  const naive = await runAccountabilitySuite(async () => new NaiveAppendOnlyAdapter());
  const liveRuns: AccountabilityReport[] = [cortex, naive];

  const factory = httpFactory();
  if (factory) {
    try {
      liveRuns.push(await runAccountabilitySuite(factory));
    } catch (error) {
      console.error(
        `HTTP adapter run skipped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  if (cortex.total !== 20 || cortex.passed !== 20) {
    const failures = cortex.probes.filter((probe) => !probe.passed);
    throw new Error(
      `Cortex v2 did not pass 20/20 (${cortex.passed}/${cortex.total}): ${failures
        .map((probe) => `${probe.id} (${probe.detail})`)
        .join("; ")}`,
    );
  }
  if (cortex.positiveControls !== 20 || cortex.positiveControlsPassed !== 20) {
    throw new Error(
      `Cortex v2 positive controls are not 20/20 (${cortex.positiveControlsPassed}/${cortex.positiveControls})`,
    );
  }
  if (naive.passed >= 20) {
    throw new Error("the naive append-only baseline unexpectedly scored 20/20");
  }

  const probeCatalog = cortex.probes.map((probe) => ({
    id: probe.id,
    category: probe.category,
    title: probe.title,
    positiveControl: probe.positiveControl.id,
  }));

  const result: ComparisonResult = {
    package: "@mocaos/cortex-accountability-compare",
    generatedAt: new Date().toISOString(),
    harness: {
      probes: 20,
      judgeFree: true,
      networkCalls: factory
        ? "none for Cortex/naive; HTTP adapter used the configured endpoints"
        : "none",
      controls: "every negative assertion is paired with a positive control",
    },
    probeCatalog,
    liveRuns,
    liveCapabilityMatrix: liveRuns.map(liveCapabilityRow),
    competitorMatrix: DOCUMENTED_COMPETITORS,
    capabilities: CAPABILITIES,
    reproduction: {
      commands: [
        "bun run evals/competitor-comparison/src/run.ts",
        "bun test evals/competitor-comparison/test",
        "npx tsc --noEmit -p evals/competitor-comparison/tsconfig.json",
      ],
    },
  };

  mkdirSync(RESULTS_DIR, { recursive: true });
  writeFileSync(
    join(RESULTS_DIR, "accountability-matrix.json"),
    `${JSON.stringify(result, null, 2)}\n`,
    "utf8",
  );
  writeFileSync(join(RESULTS_DIR, "accountability-matrix.md"), renderMarkdown(result), "utf8");
  return result;
}

if (import.meta.main) {
  try {
    const result = await runComparison();
    for (const run of result.liveRuns) {
      const failing = run.probes.filter((probe) => !probe.passed).map((probe) => probe.id);
      console.log(
        `${run.system}: ${run.passed}/${run.total} passed, ${run.positiveControlsPassed}/${run.positiveControls} controls` +
          (failing.length > 0 ? ` — gaps: ${failing.join(", ")}` : ""),
      );
    }
    console.log("\nWrote results/accountability-matrix.{json,md}\n");
    console.log(renderMarkdown(result));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
