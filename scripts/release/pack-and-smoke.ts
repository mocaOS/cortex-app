#!/usr/bin/env bun
/**
 * `bun run scripts/release/pack-and-smoke.ts` — the release gate.
 *
 * Stages, declares, bundles and `npm pack`s the five publishable Cortex
 * packages into `/tmp/opencode/cortex-pack-<runId>/`, installs the resulting
 * tarballs into an empty consumer directory outside the monorepo, and drives the
 * real CLI, the real MCP stdio server and real ESM imports on both Bun and
 * Node 22+.
 *
 * Exit code 0 means: every tarball installs from scratch, the CLI runs
 * init/record/recall/verify, `cortex-mcp` answers `server/discover` +
 * `tools/list` (8 tools) over 2026-07-28, and `@mocaos/cortex-client` plus
 * `@mocaos/cortex-pi` execute cleanly — on both runtimes.
 *
 * The workspace itself is never modified: manifest gaps are reported.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  TMP_ROOT,
  renderMarkdown,
  runPipeline,
  smokeDaemonStopReopenQuote,
  smokeServiceLaunch,
} from "./lib.ts";

const verbose = !process.argv.includes("--quiet");
const log = verbose ? (line: string) => process.stdout.write(`[release] ${line}\n`) : () => undefined;

const report = await runPipeline({ onLog: log });
const serviceLaunch = await smokeServiceLaunch({
  runId: report.runId,
  consumerDir: report.consumer.consumerDir,
  onLog: log,
});
report.consumer.serviceLaunch = serviceLaunch;
report.ok = report.ok && serviceLaunch.ok;
const daemonLifecycle = await smokeDaemonStopReopenQuote({
  runId: report.runId,
  consumerDir: report.consumer.consumerDir,
  onLog: log,
});
report.consumer.daemonLifecycle = daemonLifecycle;
report.ok = report.ok && daemonLifecycle.ok;

process.stdout.write(`\n${renderMarkdown(report)}\n`);

const outDir = join(TMP_ROOT, `cortex-pack-${report.runId}`, "report");
mkdirSync(outDir, { recursive: true });
writeFileSync(join(outDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(join(outDir, "report.md"), renderMarkdown(report));

if (!report.ok) {
  for (const reactor of report.consumer.reactors) {
    for (const failure of reactor.failures) process.stderr.write(`FAIL ${reactor.reactor}: ${failure}\n`);
  }
  for (const check of serviceLaunch.checks) {
    if (!check.ok) process.stderr.write(`FAIL service ${check.reactor}: ${check.error ?? "failed"}\n`);
  }
  for (const check of daemonLifecycle.checks) {
    if (!check.ok) process.stderr.write(`FAIL daemon ${check.reactor}: ${check.error ?? "failed"}\n`);
  }
  process.exit(1);
}

process.stdout.write(`\nrelease gate PASSED (${report.tarballs.length} tarballs)\n`);
