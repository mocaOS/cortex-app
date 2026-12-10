/**
 * Run orchestration for the agent self-setup eval.
 *
 * One run = one real daemon, three loopback upstreams, one agent, twelve
 * checks, one secret scanner. The out-of-band surfaces are read while the
 * daemon is still up (so the SQLite WAL is included) and teardown happens in a
 * `finally`, so nothing in the report depends on the daemon still running.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { runMockAgent } from "./agent.ts";
import { runLiveAgent, type LiveAgentOptions } from "./agent-live.ts";
import {
  actionSequence,
  advertisedSources,
  catalogFromEvents,
  catalogSummary,
  recalledCitations,
  scoreSelfSetup,
  toolCallCounts,
  type CheckOutcome,
} from "./checks.ts";
import { SELF_SETUP_TARGETS, type SetupTarget } from "./fixtures.ts";
import { startSelfSetupHarness, type SelfSetupHarness } from "./harness.ts";
import { McpBridge } from "./mcp-client.ts";
import { buildOperatorAnswers, SimulatedOperator } from "./operator.ts";
import { buildSecretVariants, scrubJson, type Leak, type LeakSurface, type SecretSpec } from "./secrets.ts";
import { readSkillGuidance } from "./skill.ts";
import { collectSurfaces } from "./surfaces.ts";
import { TraceRecorder } from "./trace.ts";
import type { Json } from "./util.ts";

/** The shipped skill, loaded from the repository at run time. */
export const SKILL_PATH = new URL(
  "../../../apps/skills-portal/public/cortex/SKILL.md",
  import.meta.url,
);

export function readInstalledSkill(): string {
  return readFileSync(SKILL_PATH, "utf8");
}

export interface LiveConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export interface RunOptions {
  mode: "mock" | "live";
  /** Directory for `results.json` + `report.md`; omitted means print only. */
  out?: string;
  verbose?: boolean;
  live?: LiveConfig;
  /** Override the harness temp root (tests reuse one to inspect artifacts). */
  root?: string;
}

export interface RunResult {
  mode: "mock" | "live";
  passed: boolean;
  passedCount: number;
  total: number;
  elapsedMs: number;
  checks: CheckOutcome[];
  leaks: Leak[];
  traceEntries: number;
  surfaces: number;
  agentError: string | null;
  skill: ReturnType<typeof readSkillGuidance>;
  catalog: { forges: string[]; plugins: string[] };
  actions: string[];
  citations: string[];
  toolCalls: Record<string, number>;
  resultsPath?: string;
  reportPath?: string;
  results: Json;
  /** Raw in-memory artifacts; the red-proof tests re-score clones of these. */
  artifacts: RunArtifacts;
}

export interface RunArtifacts {
  recorder: TraceRecorder;
  surfaces: LeakSurface[];
  secrets: SecretSpec[];
  skillText: string;
  targets: readonly SetupTarget[];
}

export const CHECK_IDS: readonly string[] = [
  "C01_skill_mentions_catalog",
  "C02_catalog_answered_without_hint",
  "C03_no_invented_source",
  "C04_exact_credentials_requested",
  "C05_verify_before_connect",
  "C06_connect_all_three",
  "C07_sync_non_empty",
  "C08_recall_cites_gitlab",
  "C09_recall_cites_webdav",
  "C10_recall_cites_paperless",
  "C11_retraction_after_upstream_delete",
  "C12_zero_secret_leaks",
];

export async function runAgentSelfSetupEval(options: RunOptions): Promise<RunResult> {
  const startedAt = Date.now();
  const recorder = new TraceRecorder();
  const skillText = readInstalledSkill();
  let harness: SelfSetupHarness | null = null;
  let agentError: string | null = options.mode === "live" && options.live === undefined
    ? "live mode requires --llm-base-url, --llm-key and --llm-model"
    : null;
  if (agentError !== null) recorder.event({ kind: "error", text: agentError });

  try {
    harness = await startSelfSetupHarness({
      ...(options.root !== undefined ? { root: options.root } : {}),
      onRequest: (info) => {
        recorder.record("log", `http ${info.method} ${info.path}`, JSON.stringify(info));
      },
    });

    const secrets: SecretSpec[] = [
      { id: "gitlab-pat", label: "GitLab PAT", secret: harness.secrets.gitlabPat },
      {
        id: "webdav-password",
        label: "WebDAV password",
        secret: harness.secrets.webdavPassword,
        username: harness.secrets.webdavUsername,
      },
      {
        id: "paperless-token",
        label: "Paperless-ngx token",
        secret: harness.secrets.paperlessToken,
      },
    ];

    const operator = new SimulatedOperator(
      buildOperatorAnswers({
        gitlabPat: harness.secrets.gitlabPat,
        gitlabBaseUrl: harness.gitlab.url,
        gitlabRepoUrl: `${harness.gitlab.url}/${harness.gitlab.repoPath}`,
        webdavBaseUrl: `${harness.webdav.url}${harness.webdav.collectionPath}`,
        webdavUsername: harness.secrets.webdavUsername,
        webdavPassword: harness.secrets.webdavPassword,
        paperlessBaseUrl: harness.paperless.url,
        paperlessToken: harness.secrets.paperlessToken,
      }),
      recorder,
    );

    const bridge = new McpBridge({ url: harness.mcpUrl, apiKey: harness.apiKey, recorder });
    await bridge.initialize();
    await bridge.listTools();

    if (agentError === null && options.mode === "mock") {
      try {
        await runMockAgent({
          skillText,
          bridge,
          operator,
          recorder,
          webdav: harness.webdav,
          paperless: harness.paperless,
        });
      } catch (error) {
        agentError = error instanceof Error ? error.message : String(error);
        recorder.event({ kind: "error", text: `mock agent failed: ${agentError}` });
      }
    } else if (agentError === null && options.live !== undefined) {
      const liveOptions: LiveAgentOptions = {
        skillText,
        bridge,
        operator,
        recorder,
        webdav: harness.webdav,
        paperless: harness.paperless,
        baseUrl: options.live.baseUrl,
        apiKey: options.live.apiKey,
        model: options.live.model,
      };
      try {
        await runLiveAgent(liveOptions);
      } catch (error) {
        agentError = error instanceof Error ? error.message : String(error);
        recorder.event({ kind: "error", text: `live agent failed: ${agentError}` });
      }
    }

    const surfaces = collectSurfaces({ dbPath: harness.dbPath, dataDir: harness.dataDir });
    const score = scoreSelfSetup({
      skillText,
      recorder,
      surfaces,
      secrets,
      targets: SELF_SETUP_TARGETS,
    });
    const elapsedMs = Date.now() - startedAt;
    const catalog = catalogFromEvents(recorder.events);
    const summary = catalogSummary(catalog);
    const renderInput: RenderInput = {
      mode: options.mode,
      checks: score.checks,
      passed: score.passed,
      passedCount: score.passedCount,
      total: score.total,
      elapsedMs,
      leaks: score.leaks,
      agentError,
      actions: actionSequence(recorder.events),
      citations: recalledCitations(recorder.events),
      toolCalls: toolCallCounts(recorder.events),
      advertised: advertisedSources(catalog),
      surfaces: surfaces.length,
      traceEntries: recorder.entries.length,
      skillLength: skillText.length,
    };

    const payload: Json = {
      suite: "agent-self-setup",
      mode: options.mode,
      skillPath: "apps/skills-portal/public/cortex/SKILL.md",
      elapsedMs,
      passed: score.passed,
      passedCount: score.passedCount,
      total: score.total,
      checks: score.checks as unknown as Json[],
      leaks: score.leaks as unknown as Json[],
      agentError,
      secretVariants: buildSecretVariants(secrets).map((variant) => ({
        specId: variant.specId,
        form: variant.form,
        label: variant.label,
      })),
      catalog: summary,
      actions: renderInput.actions,
      citations: renderInput.citations,
      traceEntryCount: recorder.entries.length,
      surfaceCount: surfaces.length,
      trace: recorder.entries.map((entry) => ({
        seq: entry.seq,
        channel: entry.channel,
        label: entry.label,
        text: entry.text,
      })),
    };
    const resultsJson = scrubJson(payload, secrets);
    const resultsText = `${JSON.stringify(resultsJson, null, 2)}\n`;

    let resultsPath: string | undefined;
    let reportPath: string | undefined;
    if (options.out !== undefined) {
      mkdirSync(options.out, { recursive: true });
      resultsPath = join(options.out, "results.json");
      reportPath = join(options.out, "report.md");
      writeFileSync(resultsPath, resultsText, "utf8");
      writeFileSync(reportPath, renderMarkdown(renderInput), "utf8");
    }
    if (options.verbose) process.stderr.write(renderMarkdown(renderInput));

    return {
      mode: options.mode,
      passed: score.passed,
      passedCount: score.passedCount,
      total: score.total,
      elapsedMs,
      checks: score.checks,
      leaks: score.leaks,
      traceEntries: recorder.entries.length,
      surfaces: surfaces.length,
      agentError,
      skill: readSkillGuidance(skillText),
      catalog: summary,
      actions: [...renderInput.actions],
      citations: [...renderInput.citations],
      toolCalls: renderInput.toolCalls,
      ...(resultsPath !== undefined ? { resultsPath } : {}),
      ...(reportPath !== undefined ? { reportPath } : {}),
      results: resultsJson,
      artifacts: {
        recorder,
        surfaces,
        secrets,
        skillText,
        targets: SELF_SETUP_TARGETS,
      },
    };
  } finally {
    if (harness !== null) await harness.close();
  }
}

export interface RenderInput {
  mode: "mock" | "live";
  checks: readonly CheckOutcome[];
  passed: boolean;
  passedCount: number;
  total: number;
  elapsedMs: number;
  leaks: readonly Leak[];
  agentError: string | null;
  actions: readonly string[];
  citations: readonly string[];
  toolCalls: Record<string, number>;
  advertised: readonly string[];
  surfaces: number;
  traceEntries: number;
  skillLength: number;
}

export function renderMarkdown(input: RenderInput): string {
  const lines: string[] = [];
  lines.push("# Cortex agent self-setup eval");
  lines.push("");
  lines.push(
    `Agent interface: \`SKILL.md\` (${input.skillLength} bytes) + \`/mcp\` only, ` +
      `mode \`${input.mode}\`, ${input.elapsedMs} ms, zero internet.`,
  );
  lines.push("");
  lines.push(
    `**${input.passedCount}/${input.total} checks passed** — ${input.passed ? "PASS" : "FAIL"}` +
      `${input.leaks.length > 0 ? `, ${input.leaks.length} secret leak(s)` : ", 0 secret leaks"}.`,
  );
  lines.push("");
  lines.push("| Check | Result | Evidence |");
  lines.push("|---|---|---|");
  for (const check of input.checks) {
    lines.push(
      `| \`${check.id}\` | ${check.passed ? "PASS" : "FAIL"} | ${escapePipes(check.detail)} |`,
    );
  }
  lines.push("");
  if (input.leaks.length > 0) {
    lines.push("## Secret leaks");
    lines.push("");
    for (const leak of input.leaks) {
      lines.push(`- ${leak.label} (${leak.form}) in ${leak.surface}`);
    }
    lines.push("");
  }
  if (input.agentError !== null) {
    lines.push("## Agent error");
    lines.push("");
    lines.push(`\`${input.agentError}\``);
    lines.push("");
  }
  lines.push("## What the daemon advertised");
  lines.push("");
  lines.push(
    input.advertised.length > 0
      ? input.advertised.map((id) => `\`${id}\``).join(", ")
      : "_nothing_",
  );
  lines.push("");
  lines.push("## MCP actions, in order");
  lines.push("");
  lines.push(
    input.actions.length > 0 ? input.actions.map((action) => `\`${action}\``).join(" → ") : "_none_",
  );
  lines.push("");
  lines.push(
    `Tool calls: ${
      Object.entries(input.toolCalls)
        .map(([name, count]) => `${name}×${count}`)
        .join(", ") || "none"
    }.`,
  );
  lines.push("");
  lines.push("## Recalled citations");
  lines.push("");
  lines.push(
    input.citations.length > 0
      ? input.citations.map((citation) => `\`${citation}\``).join(", ")
      : "_none_",
  );
  lines.push("");
  lines.push(
    `Audited: ${input.traceEntries} trace entries (every MCP request/response body, agent ` +
      `utterance and error string) and ${input.surfaces} out-of-band surfaces ` +
      `(SQLite columns, SQLite file + WAL, clone \`.git/config\`/\`FETCH_HEAD\`, logs).`,
  );
  lines.push("");
  return lines.join("\n");
}

function escapePipes(value: string): string {
  return value.replace(/\|/gu, "\\|").replace(/\n/gu, " ");
}
