/**
 * Wave 64 — real-host continuity E2E across real OS child processes.
 *
 * One real Cortex HTTP daemon (its own OS process, real SQLite store) is
 * started under an isolated temporary HOME. Fresh `bun` and `python3`
 * subprocesses then load the installed adapter/plugin entry points in
 * different working directories and talk to that daemon with ZERO
 * constructor-injected continuity transports (`transportInjected === false`):
 *
 *  - Pi: the real `@mocaos/cortex-pi` extension entry point auto-discovers the
 *    installed `~/.cortex/pi-continuity.json` sidecar, compacts, and writes a
 *    task handoff referencing the approved duration exception;
 *  - Maintainer: revokes the exception through the daemon HTTP surface while
 *    background repair is paused;
 *  - Hermes: the installed `plugins/cortex/__init__.py` MemoryProvider
 *    (python3, different cwd) initializes, renders exactly one sourced
 *    warning, re-reads the updated `ms` rule under its own key, and
 *    acknowledges delivery;
 *  - Crash-before-ack: a fresh installed Hermes process renders the warning
 *    and exits before acknowledgement; a second fresh process retries,
 *    receives the idempotent redelivery without a duplicate warning, and
 *    acknowledges;
 *  - Claude Code portable `UserPromptSubmit` / `Stop` hook scripts (real
 *    `sh -c` + installed `node`/`bun` runtime) execute against the same daemon;
 *  - OpenCode V2 default plugin (`{ id, setup }`) runs its prompt-recall and
 *    compaction hooks against the same SQLite store while the daemon serves it.
 *
 * Host mode labels are explicit. Everything here is
 * `"real_installed_subprocess"`: bun/python child processes load the real
 * installed entry points and hook scripts. `"external_host_binary"` is
 * reserved for a future run driven by an actual proprietary host binary (for
 * example the `claude` or `opencode` CLI), so these subprocess provider runs
 * are never represented as full proprietary host-GUI runs.
 *
 * Every spawned daemon and child process is reaped in `finally`; the temp
 * root and its isolated HOME are removed unless `keepTempDir` is requested.
 */

import { Database } from "bun:sqlite";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  ApiKeyStore,
  CortexEngine,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  decisionClaimKey,
  decisionContent,
  generateKeypair,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
  type ResolutionAuthorityPolicy,
} from "../../../packages/core/src/index.ts";
import { installHarness } from "../../../packages/cli/src/installer.ts";
import { buildClaudeHooksSettings } from "../../../packages/adapters/claude-code/src/config.ts";

// ---------------------------------------------------------------------------
// Public labels and scenario constants
// ---------------------------------------------------------------------------

export type HostMode = "real_installed_subprocess" | "external_host_binary";

export interface P64RealHostOptions {
  /** Root for ephemeral runs (default `/tmp/opencode` when present). */
  tempRoot?: string;
  /** Keep the temp root after cleanup for inspection. */
  keepTempDir?: boolean;
  log?: (line: string) => void;
}

const SCOPE = "scope:private";
const SUBJECT = "symbol:src/export/legacy-duration.ts#formatDuration";
const SETTING = "duration.unit";
const DEFAULT_EVIDENCE_ID = "ev_duration_default_ms";
const DEFAULT_BELIEF_ID = "bel_duration_default_ms";
const EXCEPTION_EVIDENCE_ID = "ev_formatDuration_exception_s";
const EXCEPTION_BELIEF_ID = "bel_formatDuration_exception_s";
const CODE_EVIDENCE_ID = "ev_formatDuration_code";
const REVOCATION_SOURCE_URI = "repo://docs/revocations/duration-exception-r2.md";
const CLAUDE_STOP_SESSION = "claude-p64-stop";
const CLAUDE_STOP_SOURCE_URI = `claude-code:session:${CLAUDE_STOP_SESSION}`;
const CLAUDE_TRANSCRIPT_SECRET = "CLAUDE_STOP_TRANSCRIPT_SECRET_DO_NOT_ARCHIVE";
const OPENCODE_SESSION = "opencode-p64-session";

const PI_PRINCIPAL = "pi:agent";
const HERMES_PRINCIPAL = "hermes:agent";
const MAINTAINER_PRINCIPAL = "curator:duration-maintainer";
const DAEMON_PRINCIPAL = "host:cortex-daemon";
const CLAUDE_PRINCIPAL = "claude-code:agent";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const CORE_INDEX_PATH = resolve(REPO_ROOT, "packages/core/src/index.ts");
const PI_INDEX_PATH = resolve(REPO_ROOT, "packages/adapters/pi/src/index.ts");
const SERVER_PATH = resolve(REPO_ROOT, "packages/cli/src/server.ts");
const CLI_BIN_PATH = resolve(REPO_ROOT, "packages/cli/src/bin.ts");
const OPENCODE_INDEX_PATH = resolve(
  REPO_ROOT,
  "packages/adapters/opencode/src/index.ts",
);

// ---------------------------------------------------------------------------
// Report shapes
// ---------------------------------------------------------------------------

export interface ContinuityRefView {
  scopeId: string;
  evidenceId: string;
  contentHash: string;
  beliefId?: string;
}

export interface ResolutionView {
  state: string | null;
  reason: string | null;
  value: string | null;
  basisEvidenceIds: string[];
  alternativeValues: string[];
  missing: unknown[];
  rawJson: string;
}

export interface DaemonReport {
  hostMode: HostMode;
  pid: number;
  port: number;
  url: string;
  dbPath: string;
  scopeId: string;
  repairPaused: boolean;
  stdoutReady: string;
}

export interface PiProcessReport {
  host: "pi";
  hostMode: HostMode;
  pid: number;
  cwd: string;
  entryPoint: string;
  transportInjected: boolean;
  controllerTransportInjected: boolean;
  profile: {
    enabled: boolean;
    source: string;
    daemonUrl: string;
    scopeId: string;
    principalId: string;
    taskKey: string;
    cursorPath: string;
    profilePath: string | null;
  };
  events: Array<Record<string, unknown>>;
  compactResult: Record<string, unknown> | null;
  localCheckpoints: Array<{
    evidenceId: string;
    contentHash: string;
    scopeId: string;
    sourceClass: string;
  }>;
  handoff: Record<string, unknown>;
  tools: string[];
}

export interface HermesProcessReport {
  host: "hermes";
  hostMode: HostMode;
  transportInjected: boolean;
  pid: number;
  cwd: string;
  loadedFrom: string;
  pluginDir: string;
  constructorTransportInjected: boolean;
  initializeTransportKwargPassed: boolean;
  managerEnabled: boolean;
  transportKind: string | null;
  resume: {
    status: string | null;
    checkpointIds: string[];
    headRevision: number | null;
    acknowledgedRevision: number | null;
    revalidation: Record<string, unknown> | null;
    errorCode: string | null;
  };
  warningCount: number;
  warningLines: string[];
  lastWarning: Record<string, unknown> | null;
  blockText: string;
  prefetchText: string;
  ack: Record<string, unknown> | null;
  diagnostics: Record<string, unknown> | null;
  cursorStore: {
    exists: boolean;
    seenWarningsCount: number;
    cursorRevisions: number[];
  };
  resolution: ResolutionView | null;
  itemIds: string[];
  itemContents: string[];
}

export interface ClaudeHookReport {
  hostMode: HostMode;
  transportInjected: boolean;
  settingsPath: string;
  promptCommand: string;
  stopCommand: string;
  portableCommands: boolean;
  matchesConfigBuilder: boolean;
  userPromptSubmit: {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    containsFence: boolean;
  };
  stop: {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    transcriptPath: string;
    transcriptSha256: string;
    evidenceBySource: Array<Record<string, unknown>>;
    evidenceId: string | null;
    evidenceContent: string;
    evidenceMetadata: Record<string, unknown> | null;
    sourceClass: string | null;
    leaksTranscriptBody: boolean;
  };
  requestPaths: string[];
}

export interface OpenCodeReport {
  hostMode: HostMode;
  transportInjected: boolean;
  pid: number;
  cwd: string;
  pluginId: string;
  defaultExportUsed: boolean;
  optionsPassed: boolean;
  hookNames: string[];
  promptStatus: string | null;
  contextText: string;
  compactionSummary: string | null;
  compactionEvidenceId: string | null;
  compactionScopeId: string | null;
  cleanupReturned: boolean;
  daemonEvidence: {
    id: string | null;
    scopeId: string | null;
    sourceClass: string | null;
    content: string;
  };
}

export interface P64Cleanup {
  daemonPid: number | null;
  daemonExited: boolean;
  portClosed: boolean;
  tempDirRemoved: boolean;
  survivingPids: number[];
}

export interface P64RealHostResult {
  ok: boolean;
  durationMs: number;
  tempRoot: string;
  hostMode: HostMode;
  transportInjected: boolean;
  hostLabels: {
    pi: HostMode;
    hermes: HostMode;
    "claude-code": HostMode;
    opencode: HostMode;
  };
  scopeId: string;
  taskKey: string;
  daemon: DaemonReport;
  seed: {
    defaultEvidenceId: string;
    defaultContentHash: string;
    exceptionEvidenceId: string;
    exceptionContentHash: string;
    exceptionBeliefId: string;
    exceptionRef: ContinuityRefView;
    codeEvidenceId: string;
  };
  preRevocationResolution: ResolutionView;
  revocation: {
    whileRepairPaused: boolean;
    evidenceId: string;
    contentHash: string;
    beliefId: string;
    approvedBy: string;
    standing: string;
  };
  postRevocationResolution: ResolutionView;
  process1Pi: PiProcessReport;
  afterPi: {
    checkpointRevisions: number[];
    cursorRevisions: number[];
    checkpointSourceEvidenceIds: string[];
  };
  process2Hermes: HermesProcessReport;
  afterHermes: {
    checkpointRevisions: number[];
    cursorRevisions: number[];
    acknowledgedRevision: number | null;
  };
  process3CrashRetry: {
    hostMode: HostMode;
    crash: HermesProcessReport;
    retry: HermesProcessReport;
    crashCursorResetAfterRender: boolean;
    combinedWarningsShown: number;
    replayedCheckpointIds: string[];
    idempotentRedelivery: boolean;
  };
  afterRetry: {
    checkpointRevisions: number[];
    cursorRevisions: number[];
  };
  process4ClaudeHooks: ClaudeHookReport;
  process5OpenCodePlugin: OpenCodeReport;
  daemonRequestSummary: {
    total: number;
    countsByPath: Record<string, number>;
    requestPaths: string[];
  };
  finalStore: {
    checkpointCount: number;
    checkpointRevisions: number[];
    cursorRevisions: number[];
    checkpointRefEvidenceIds: string[];
    evidenceIds: string[];
    sourceClasses: string[];
    auditOk: boolean;
    auditEntryTypes: string[];
  };
  cleanup: P64Cleanup;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function fillTemplate(template: string, values: Record<string, string>): string {
  let out = template;
  for (const [key, value] of Object.entries(values)) {
    out = out.replaceAll(key, value);
  }
  return out;
}

function cleanPath(): string {
  return process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin";
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sha256HexText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * Simulate a crash between warning render and acknowledgement: the Hermes
 * cursor store persisted `seenWarnings` during render, but no acknowledged
 * recipient cursor exists. (The fresh crash process may also have observed the
 * server's acknowledged cursor from Process 2 during resume; strip it so the
 * retry process must re-fetch checkpoints from a missing local cursor.)
 */
function stripHermesCursorAcknowledgement(cursorPath: string): boolean {
  if (!existsSync(cursorPath)) return false;
  try {
    const parsed = JSON.parse(readFileSync(cursorPath, "utf8")) as Record<string, any>;
    if (!parsed || typeof parsed !== "object") return false;
    parsed.cursors = {};
    writeFileSync(cursorPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    return true;
  } catch {
    return false;
  }
}

async function fetchJson(
  url: string,
  path: string,
  options: {
    method?: string;
    apiKey?: string;
    body?: unknown;
  } = {},
): Promise<{ status: number; body: Record<string, any>; text: string }> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (options.apiKey !== undefined) headers["X-API-Key"] = options.apiKey;
  if (options.body !== undefined) headers["content-type"] = "application/json";
  const response = await fetch(`${url}${path}`, {
    method: options.method ?? "GET",
    headers,
    ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
  });
  const text = await response.text();
  let body: Record<string, any> = {};
  if (text.trim().length > 0) {
    try {
      body = JSON.parse(text) as Record<string, any>;
    } catch {
      body = { raw: text };
    }
  }
  return { status: response.status, body, text };
}

function summarizeResolution(body: Record<string, any>): ResolutionView {
  const resolution =
    body.resolution && typeof body.resolution === "object"
      ? (body.resolution as Record<string, any>)
      : {};
  const conclusion =
    resolution.conclusion && typeof resolution.conclusion === "object"
      ? (resolution.conclusion as Record<string, any>)
      : {};
  const basis = Array.isArray(resolution.basis)
    ? (resolution.basis as Array<Record<string, any>>)
    : [];
  const alternatives = Array.isArray(resolution.alternatives)
    ? (resolution.alternatives as Array<Record<string, any>>)
    : [];
  return {
    state: typeof resolution.state === "string" ? resolution.state : null,
    reason: typeof resolution.reason === "string" ? resolution.reason : null,
    value: typeof conclusion.value === "string" ? conclusion.value : null,
    basisEvidenceIds: basis
      .map((entry) => (typeof entry.evidenceId === "string" ? entry.evidenceId : ""))
      .filter((entry) => entry.length > 0),
    alternativeValues: alternatives
      .map((entry) =>
        typeof entry.value === "string"
          ? entry.value
          : typeof entry.conclusion?.value === "string"
            ? entry.conclusion.value
            : "",
      )
      .filter((entry) => entry.length > 0),
    missing: Array.isArray(resolution.missing) ? resolution.missing : [],
    rawJson: JSON.stringify(resolution),
  };
}

interface SqliteCheckpointRow {
  revision: number;
  sequence: number;
  sender: string;
  recipient: string;
  payload_json: string;
}

function readContinuitySqlite(
  dbPath: string,
  scopeId: string,
  taskKey: string,
): {
  checkpointRevisions: number[];
  cursorRevisions: number[];
  acknowledgedRevision: number | null;
  checkpointSourceEvidenceIds: string[];
  checkpointPayloads: Array<Record<string, any>>;
} {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .prepare(
        `SELECT revision, sequence, sender, recipient, payload_json
         FROM continuity_checkpoints
         WHERE scope_id = ? AND session_id = ?
         ORDER BY revision ASC`,
      )
      .all(scopeId, taskKey) as SqliteCheckpointRow[];
    const cursors = db
      .prepare(
        `SELECT revision FROM continuity_cursors
         WHERE scope_id = ? AND session_id = ?
         ORDER BY revision ASC`,
      )
      .all(scopeId, taskKey) as Array<{ revision: number }>;
    const payloads: Array<Record<string, any>> = [];
    const sourceIds: string[] = [];
    for (const row of rows) {
      try {
        const payload = JSON.parse(row.payload_json) as Record<string, any>;
        payloads.push(payload);
        const refs = Array.isArray(payload.sourceRefs) ? payload.sourceRefs : [];
        for (const ref of refs) {
          if (
            ref &&
            typeof ref === "object" &&
            typeof (ref as Record<string, any>).evidenceId === "string"
          ) {
            sourceIds.push((ref as Record<string, any>).evidenceId as string);
          }
        }
      } catch {
        payloads.push({});
      }
    }
    const revisions = rows.map((row) => Number(row.revision));
    const cursorRevisions = cursors.map((row) => Number(row.revision));
    return {
      checkpointRevisions: revisions,
      cursorRevisions,
      acknowledgedRevision:
        cursorRevisions.length > 0 ? Math.max(...cursorRevisions) : null,
      checkpointSourceEvidenceIds: sourceIds,
      checkpointPayloads: payloads,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Child driver scripts (written into the temp root and run as fresh OS procs)
// ---------------------------------------------------------------------------

function piChildTemplate(): string {
  return String.raw`
import { existsSync, readFileSync } from "node:fs";

const payload = JSON.parse(await Bun.stdin.text());
const core = await import(__CORE_INDEX__);
const piPkg = await import(__PI_INDEX__);

const handlers = new Map();
const tools = [];
const piHost = {
  on(event, handler) {
    const list = handlers.get(event) || [];
    list.push(handler);
    handlers.set(event, list);
    return function () {};
  },
  registerTool(definition) {
    tools.push(definition && definition.name ? definition.name : "?");
    return function () {};
  },
  registerMcpServer() {},
};

async function dispatch(event, data) {
  const list = handlers.get(event) ? handlers.get(event).slice() : [];
  let result;
  for (const handler of list) {
    const value = await handler(Object.assign({}, data, { type: event }), {
      cwd: process.cwd(),
    });
    if (value !== undefined) result = value;
  }
  return result;
}

const events = [];
const extensionOptions = {
  cwd: process.cwd(),
  dbPath: payload.dbPath,
  scopeId: payload.scopeId,
  identityPath: payload.identityPath,
  principal: payload.principal,
  autoCapture: false,
  sessionTelemetry: false,
  logger: function () {},
  onContinuityEvent: function (event) {
    events.push(JSON.parse(JSON.stringify(event)));
  },
};
const transportInjected =
  Object.prototype.hasOwnProperty.call(extensionOptions, "continuityTransport") ||
  Object.prototype.hasOwnProperty.call(extensionOptions, "transport");

const factory = piPkg.createCortexExtension(extensionOptions);
await factory(piHost);
await dispatch("session_start", {
  reason: "startup",
  previousSessionFile: payload.taskKey,
  sessionFile: payload.taskKey,
});

const compactResult = await dispatch("session_before_compact", {
  reason: "threshold",
  willRetry: false,
  preparation: { firstKeptEntryId: "entry-1", tokensBefore: 120 },
  branchEntries: payload.branchEntries,
  signal: new AbortController().signal,
});

const controllerOptions = { cwd: process.cwd(), logger: function () {} };
const controller = piPkg.createPiInstalledContinuityController(controllerOptions);
const handoff = await controller.onTaskHandoff({
  taskKey: payload.taskKey,
  sessionId: payload.taskKey,
  recipient: payload.recipient,
  turnId: "p64-duration-exception-handoff",
  createdAt: Date.now(),
  unresolvedSettings: [payload.setting],
  sourceRefs: [payload.exceptionRef],
});

await dispatch("session_shutdown", { reason: "quit" });

let localCheckpoints = [];
try {
  const localEngine = new core.CortexEngine({ dbPath: payload.dbPath });
  localCheckpoints = localEngine
    .listEvidence(payload.scopeId)
    .filter(function (item) {
      return item.sourceClass === "pi_compaction_checkpoint";
    })
    .map(function (item) {
      return {
        evidenceId: item.id,
        contentHash: item.contentHash,
        scopeId: item.scopeId,
        sourceClass: item.sourceClass,
      };
    });
  localEngine.close();
} catch (error) {
  localCheckpoints = [];
}

let profile;
try {
  const loaded = piPkg.loadPiContinuityProfile({ cwd: process.cwd() });
  profile = {
    enabled: loaded.enabled,
    source: loaded.source,
    daemonUrl: loaded.daemonUrl,
    scopeId: loaded.scopeId,
    principalId: loaded.principalId,
    taskKey: loaded.taskKey,
    cursorPath: loaded.cursorPath,
    profilePath: loaded.profilePath,
  };
} catch (error) {
  profile = {
    enabled: false,
    source: "none",
    daemonUrl: "",
    scopeId: "",
    principalId: "",
    taskKey: "",
    cursorPath: "",
    profilePath: null,
  };
}

console.log(JSON.stringify({
  host: "pi",
  hostMode: "real_installed_subprocess",
  pid: process.pid,
  cwd: process.cwd(),
  entryPoint: __PI_INDEX__,
  transportInjected: transportInjected,
  controllerTransportInjected:
    Object.prototype.hasOwnProperty.call(controllerOptions, "transport") ||
    Object.prototype.hasOwnProperty.call(controllerOptions, "continuityTransport"),
  profile: profile,
  events: events,
  compactResult: compactResult === undefined ? null : JSON.parse(JSON.stringify(compactResult)),
  localCheckpoints: localCheckpoints,
  handoff: JSON.parse(JSON.stringify(handoff)),
  tools: tools,
}));
`;
}

function hermesChildTemplate(): string {
  return String.raw`
import importlib
import json
import os
import sys
from pathlib import Path

payload = json.load(sys.stdin)
plugin_dir = Path(payload["pluginDir"]).resolve()
plugins_root = plugin_dir.parent
sys.path.insert(0, str(plugins_root))
plugin = importlib.import_module(plugin_dir.name)
loaded_from = str(Path(plugin.__file__).resolve())

def clone(value):
    return json.loads(json.dumps(value))

def cursor_summary(path_string):
    path = Path(path_string)
    if not path.exists():
        return {"exists": False, "seenWarningsCount": 0, "cursorRevisions": []}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return {"exists": True, "seenWarningsCount": 0, "cursorRevisions": []}
    seen = data.get("seenWarnings") if isinstance(data, dict) else None
    cursors = data.get("cursors") if isinstance(data, dict) else None
    revisions = []
    if isinstance(cursors, dict):
        for value in cursors.values():
            if isinstance(value, dict) and isinstance(value.get("revision"), int):
                revisions.append(int(value["revision"]))
    return {
        "exists": True,
        "seenWarningsCount": len(seen) if isinstance(seen, list) else 0,
        "cursorRevisions": sorted(revisions),
    }

def resume_view(outcome):
    if not isinstance(outcome, dict):
        return {
            "status": None,
            "checkpointIds": [],
            "headRevision": None,
            "acknowledgedRevision": None,
            "revalidation": None,
            "errorCode": None,
        }
    result = outcome.get("result") if isinstance(outcome.get("result"), dict) else {}
    checkpoints = result.get("checkpoints") if isinstance(result.get("checkpoints"), list) else []
    return {
        "status": outcome.get("status"),
        "checkpointIds": [
            cp.get("checkpointId")
            for cp in checkpoints
            if isinstance(cp, dict) and isinstance(cp.get("checkpointId"), str)
        ],
        "headRevision": result.get("headRevision"),
        "acknowledgedRevision": result.get("acknowledgedRevision"),
        "revalidation": result.get("revalidation"),
        "errorCode": outcome.get("code"),
    }

def resolution_view(raw):
    if not isinstance(raw, dict):
        return None
    resolution = raw.get("resolution")
    if not isinstance(resolution, dict):
        return None
    conclusion = resolution.get("conclusion") if isinstance(resolution.get("conclusion"), dict) else {}
    basis = resolution.get("basis") if isinstance(resolution.get("basis"), list) else []
    alternatives = resolution.get("alternatives") if isinstance(resolution.get("alternatives"), list) else []
    alt_values = []
    for entry in alternatives:
        if isinstance(entry, dict):
            if isinstance(entry.get("value"), str):
                alt_values.append(entry["value"])
            elif isinstance(entry.get("conclusion"), dict) and isinstance(entry["conclusion"].get("value"), str):
                alt_values.append(entry["conclusion"]["value"])
    return {
        "state": resolution.get("state"),
        "reason": resolution.get("reason"),
        "value": conclusion.get("value"),
        "basisEvidenceIds": [
            ref.get("evidenceId")
            for ref in basis
            if isinstance(ref, dict) and isinstance(ref.get("evidenceId"), str)
        ],
        "alternativeValues": alt_values,
        "missing": resolution.get("missing") if isinstance(resolution.get("missing"), list) else [],
        "rawJson": json.dumps(resolution, sort_keys=True, ensure_ascii=False),
    }

provider = plugin.CortexMemoryProvider()
constructor_transport_injected = (
    getattr(provider, "_continuity_constructor_transport", None) is not None
)
provider.initialize(
    payload["sessionId"],
    hermes_home=payload["hermesHome"],
    agent_identity=payload["principal"],
    agent_context="primary",
    platform="cli",
    cwd=os.getcwd(),
)
manager = getattr(provider, "_continuity_manager", None)
resume = provider.last_continuity_resume

action = payload["action"]
warning_lines = []
prefetch_text = ""
block_text = ""
resolution = None
item_ids = []
item_contents = []
if action == "flagship":
    prefetch_text = provider.prefetch(payload["promptQuery"], session_id=payload["taskKey"])
    block_text = prefetch_text
    warning_lines = [line for line in prefetch_text.splitlines() if "[continuity warning" in line]
    client = provider._bind_client()
    body = {
        "query": payload["pipelineQuery"],
        "k": 8,
        "max_tokens": 2000,
        "scope": payload["scopeId"],
        "resolution": {
            "subject": payload["subject"],
            "setting": payload["setting"],
        },
    }
    try:
        raw_recall = client._call("recall", "POST", client.ROUTE_RECALL, body)
    except Exception as exc:
        raw_recall = {"error": {"message": str(exc), "code": getattr(exc, "code", None)}}
    resolution = resolution_view(raw_recall)
    items = raw_recall.get("items") if isinstance(raw_recall, dict) else []
    if isinstance(items, list):
        for item in items:
            if not isinstance(item, dict):
                continue
            item_id = item.get("id") or item.get("evidenceId") or item.get("evidence_id")
            if isinstance(item_id, str):
                item_ids.append(item_id)
            content = item.get("content") if item.get("content") is not None else item.get("text")
            if isinstance(content, str):
                item_contents.append(content)
elif action == "crash":
    block_text = manager.render_prefetch_block(max_tokens=1200, action="prefetch")
    prefetch_text = block_text
    warning_lines = [line for line in block_text.splitlines() if "[continuity warning" in line]
elif action == "retry":
    prefetch_text = provider.prefetch(payload["promptQuery"], session_id=payload["taskKey"])
    block_text = prefetch_text
    warning_lines = [line for line in prefetch_text.splitlines() if "[continuity warning" in line]

last_warning = manager.last_warning if manager is not None else None
ack = provider.last_continuity_ack
diagnostics = manager.diagnostics() if manager is not None else None
cursor_summary_value = (
    cursor_summary(str(manager.cursor_path)) if manager is not None else cursor_summary("")
)
transport_obj = manager.transport if manager is not None else None
transport_kind = type(transport_obj).__name__ if transport_obj is not None else None

if provider is not None:
    try:
        provider.shutdown()
    except Exception:
        pass

print(json.dumps({
    "host": "hermes",
    "hostMode": "real_installed_subprocess",
    "transportInjected": bool(constructor_transport_injected),
    "pid": os.getpid(),
    "cwd": os.getcwd(),
    "loadedFrom": loaded_from,
    "pluginDir": str(plugin_dir),
    "constructorTransportInjected": bool(constructor_transport_injected),
    "initializeTransportKwargPassed": False,
    "managerEnabled": bool(manager is not None and getattr(manager, "enabled", False)),
    "transportKind": transport_kind,
    "resume": resume_view(resume),
    "warningCount": len(warning_lines),
    "warningLines": warning_lines,
    "lastWarning": clone(last_warning) if last_warning is not None else None,
    "blockText": block_text,
    "prefetchText": prefetch_text,
    "ack": clone(ack) if ack is not None else None,
    "diagnostics": clone(diagnostics) if diagnostics is not None else None,
    "cursorStore": cursor_summary_value,
    "resolution": resolution,
    "itemIds": item_ids,
    "itemContents": item_contents,
}, ensure_ascii=False));
`;
}

function opencodeChildTemplate(): string {
  return String.raw`
const payload = JSON.parse(await Bun.stdin.text());
const opencodePkg = await import(__OPENCODE_INDEX__);
const plugin = opencodePkg.default;

const hooks = new Map();
const ctx = {
  location: { directory: process.cwd() },
  options: {},
  session: {
    hook(name, callback) {
      hooks.set(name, callback);
      return Promise.resolve({ dispose() {} });
    },
  },
};

const cleanup = await plugin.setup(ctx);
const hookNames = Array.from(hooks.keys()).sort();

await hooks.get("prompt")({
  sessionID: payload.sessionId,
  prompt: { type: "text", text: payload.query },
});
const contextEvent = {
  sessionID: payload.sessionId,
  system: [],
  messages: [{ role: "user", content: payload.query }],
};
await hooks.get("context")(contextEvent);
const systemParts = Array.isArray(contextEvent.system) ? contextEvent.system : [];
const contextText = systemParts
  .map(function (part) {
    return part && typeof part.text === "string" ? part.text : "";
  })
  .join("\n");

const compactionEvent = {
  sessionID: payload.sessionId,
  messages: [
    {
      role: "user",
      content: "formatDuration returns duration.unit in ms after the exception revocation.",
    },
    { role: "assistant", content: "Updated the exporter to milliseconds." },
  ],
};
await hooks.get("compaction")(compactionEvent);
const result = compactionEvent.result && typeof compactionEvent.result === "object"
  ? compactionEvent.result
  : {};
const metadata = result.metadata && typeof result.metadata === "object" ? result.metadata : {};

let cleaned = false;
if (typeof cleanup === "function") {
  await cleanup();
  cleaned = true;
}

console.log(JSON.stringify({
  host: "opencode",
  hostMode: "real_installed_subprocess",
  pid: process.pid,
  cwd: process.cwd(),
  pluginId: plugin && typeof plugin.id === "string" ? plugin.id : "",
  defaultExportUsed: true,
  optionsPassed: false,
  hookNames: hookNames,
  promptStatus: null,
  contextText: contextText,
  compactionSummary: typeof result.summary === "string" ? result.summary : null,
  compactionEvidenceId:
    typeof metadata.cortexEvidenceId === "string" ? metadata.cortexEvidenceId : null,
  compactionScopeId:
    typeof metadata.cortexScopeId === "string" ? metadata.cortexScopeId : null,
  cleanupReturned: cleaned,
}));
`;
}

function daemonBootstrapTemplate(): string {
  return String.raw`
import { appendFileSync, readFileSync } from "node:fs";

const config = JSON.parse(readFileSync(__CONFIG_PATH__, "utf8"));
const core = await import(__CORE_INDEX__);
const serverPkg = await import(__SERVER_PATH__);
const engine = new core.CortexEngine({
  dbPath: config.dbPath,
  repairPaused: true,
  continuity: { grants: config.grants, captureEnabled: false },
});
for (const principal of config.principals) {
  engine.registerPrincipal(principal);
}
const server = serverPkg.createCortexHttpServer(engine, config.signer, {
  defaultScopeId: config.scopeId,
  dataDir: config.daemonDir,
  curatorSigner: config.curatorSigner,
  repairPaused: true,
  onRequest: function (info) {
    try {
      appendFileSync(config.requestLog, JSON.stringify(info) + "\n");
    } catch (error) {
      /* request logging is diagnostic only */
    }
  },
});
const info = await server.listen(0, "127.0.0.1");
console.log(JSON.stringify({
  status: "ready",
  url: info.url,
  port: info.port,
  pid: process.pid,
  repairPaused: engine.repairPaused(),
  dbPath: config.dbPath,
}));
let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  Promise.resolve(server.close())
    .catch(function () {})
    .finally(function () {
      try {
        engine.close();
      } catch (error) {
        /* already closed */
      }
      process.exit(0);
    });
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
setInterval(function () {}, 1 << 30);
`;
}

// ---------------------------------------------------------------------------
// Scenario harness
// ---------------------------------------------------------------------------

class P64Scenario {
  readonly root: string;
  readonly home: string;
  readonly tmp: string;
  readonly daemonDir: string;
  readonly piCwd: string;
  readonly hermesCwd: string;
  readonly hermesCrashCwd: string;
  readonly hermesRetryCwd: string;
  readonly claudeCwd: string;
  readonly opencodeCwd: string;
  readonly dbPath: string;
  readonly taskKey: string;
  readonly scopeId = SCOPE;
  readonly clockNow = Date.now();
  readonly children = new Set<ChildProcess>();
  readonly keepTempDir: boolean;
  readonly log: (line: string) => void;

  readonly daemonPrincipal: PrincipalKeypair;
  readonly maintainer: PrincipalKeypair;
  readonly piPrincipal: PrincipalKeypair;
  readonly hermesPrincipal: PrincipalKeypair;
  readonly claudePrincipal: PrincipalKeypair;

  keys: Record<"pi" | "hermes" | "maintainer" | "claude", string> = {
    pi: "",
    hermes: "",
    maintainer: "",
    claude: "",
  };

  seed!: {
    defaultEvidence: EvidenceRecord;
    defaultBelief: BeliefRecord;
    exceptionEvidence: EvidenceRecord;
    exceptionBelief: BeliefRecord;
    codeEvidence: EvidenceRecord;
    exceptionRef: ContinuityRefView;
  };

  daemonChild?: ChildProcess;
  daemonPid: number | null = null;
  daemonUrl = "";
  daemonPort = 0;
  daemonStderr = "";
  daemonReadyLine = "";
  daemonExited = false;
  daemonStopInfo?: { daemonExited: boolean; portClosed: boolean };

  readonly requestLogPath: string;
  readonly hermesHome: string;
  readonly hermesCrashHome: string;
  readonly piIdentityPath: string;
  readonly hermesIdentityPath: string;
  readonly hermesCrashIdentityPath: string;
  readonly hermesPluginDir: string;
  readonly hermesCrashPluginDir: string;
  readonly piSidecarPath: string;
  readonly hermesSidecarPath: string;
  readonly claudeSettingsPath: string;
  readonly claudeBinDir: string;
  readonly piScriptPath: string;
  readonly hermesScriptPath: string;
  readonly opencodeScriptPath: string;
  readonly daemonScriptPath: string;
  readonly daemonConfigPath: string;
  private cleanupValue: P64Cleanup | null = null;
  private closed = false;

  constructor(options: P64RealHostOptions) {
    const tempRoot = options.tempRoot ?? (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
    mkdirSync(tempRoot, { recursive: true });
    this.root = mkdtempSync(join(tempRoot, "cortex-p64-real-host-"));
    this.home = join(this.root, "home");
    this.tmp = join(this.root, "tmp");
    this.daemonDir = join(this.root, "daemon");
    this.piCwd = join(this.root, "cwds", "pi");
    this.hermesCwd = join(this.root, "cwds", "hermes");
    this.hermesCrashCwd = join(this.root, "cwds", "hermes-crash");
    this.hermesRetryCwd = join(this.root, "cwds", "hermes-retry");
    this.claudeCwd = join(this.root, "cwds", "claude");
    this.opencodeCwd = join(this.root, "cwds", "opencode");
    this.dbPath = join(this.daemonDir, "cortex.db");
    this.keepTempDir = options.keepTempDir === true;
    this.log = options.log ?? (() => {});
    this.taskKey =
      "cortex/task-key@1:" +
      createHash("sha256")
        .update(`repo://cortex-app|duration-ms-exception|${SCOPE}`)
        .digest("hex")
        .slice(0, 32);

    this.daemonPrincipal = generateKeypair(DAEMON_PRINCIPAL, "agent");
    this.maintainer = generateKeypair(MAINTAINER_PRINCIPAL, "curator");
    this.piPrincipal = generateKeypair(PI_PRINCIPAL, "agent");
    this.hermesPrincipal = generateKeypair(HERMES_PRINCIPAL, "agent");
    this.claudePrincipal = generateKeypair(CLAUDE_PRINCIPAL, "agent");

    this.requestLogPath = join(this.daemonDir, "requests.jsonl");
    this.hermesHome = join(this.home, ".hermes");
    this.hermesCrashHome = join(this.home, ".hermes-crash");
    this.piIdentityPath = join(this.piCwd, ".cortex", "principals", "pi-ed25519.json");
    this.hermesIdentityPath = join(
      this.hermesHome,
      "principals",
      "hermes-ed25519.json",
    );
    this.hermesCrashIdentityPath = join(
      this.hermesCrashHome,
      "principals",
      "hermes-ed25519.json",
    );
    this.hermesPluginDir = join(this.hermesHome, "plugins", "cortex");
    this.hermesCrashPluginDir = join(this.hermesCrashHome, "plugins", "cortex");
    this.piSidecarPath = join(this.home, ".cortex", "pi-continuity.json");
    this.hermesSidecarPath = join(this.hermesHome, "cortex.json");
    this.claudeSettingsPath = join(this.home, ".claude", "settings.json");
    this.claudeBinDir = join(this.root, "bin");
    this.piScriptPath = join(this.root, "p64-pi-child.ts");
    this.hermesScriptPath = join(this.root, "p64-hermes-child.py");
    this.opencodeScriptPath = join(this.root, "p64-opencode-child.ts");
    this.daemonScriptPath = join(this.daemonDir, "p64-daemon.ts");
    this.daemonConfigPath = join(this.daemonDir, "p64-daemon-config.json");
  }

  cleanEnv(extra: Record<string, string>): Record<string, string> {
    return {
      PATH: cleanPath(),
      HOME: this.home,
      TMPDIR: this.tmp,
      LANG: "C.UTF-8",
      TZ: "UTC",
      PYTHONDONTWRITEBYTECODE: "1",
      NO_COLOR: "1",
      ...extra,
    };
  }

  private writeIdentity(path: string, principal: PrincipalKeypair): void {
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify(principal, null, 2)}\n`, { mode: 0o600 });
  }

  prepareDirectories(): void {
    for (const dir of [
      this.home,
      this.tmp,
      this.daemonDir,
      this.piCwd,
      this.hermesCwd,
      this.hermesCrashCwd,
      this.hermesRetryCwd,
      this.claudeCwd,
      this.opencodeCwd,
      this.claudeBinDir,
    ]) {
      mkdirSync(dir, { recursive: true });
    }
    writeFileSync(this.requestLogPath, "");
  }

  async seedStore(): Promise<void> {
    const engine = new CortexEngine({
      dbPath: this.dbPath,
      repairPaused: true,
      continuity: {
        grants: { [SCOPE]: [PI_PRINCIPAL, HERMES_PRINCIPAL] },
        captureEnabled: false,
      },
    });
    try {
      for (const principal of [
        this.daemonPrincipal,
        this.maintainer,
        this.piPrincipal,
        this.hermesPrincipal,
        this.claudePrincipal,
      ]) {
        engine.registerPrincipal(principal);
      }
      if (!engine.getScope(SCOPE)) {
        engine.createScope(
          { id: SCOPE, name: "Private", kind: "private" },
          this.maintainer,
        );
      }
      const policy: ResolutionAuthorityPolicy = {
        schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
        revision: "duration-policy@1",
        effectiveFrom: 0,
        issuedAt: this.clockNow,
        settings: [
          {
            setting: SETTING,
            defaultSourceScopes: [SCOPE],
            registerSourceScopes: [SCOPE],
            decisionScopes: [SCOPE],
            decisionMakerPrincipalIds: [MAINTAINER_PRINCIPAL],
          },
        ],
      };
      engine.updateScope(
        SCOPE,
        {
          resolutionPolicies: [policy],
          resolutionRegisters: [
            {
              sourceId: "duration-register",
              settings: [SETTING],
              subjects: [SUBJECT],
              method: "register",
              revision: "duration-register@r1",
              feedState: "current",
              authorized: true,
              configured: true,
            },
          ],
        },
        this.maintainer,
      );
      engine.grantContinuity(SCOPE, PI_PRINCIPAL);
      engine.grantContinuity(SCOPE, HERMES_PRINCIPAL);

      const defaultEvidence = await engine.recordEvidence(
        {
          scopeId: SCOPE,
          content:
            "Repository duration default: every exporter returns durations in ms unless an approved compatibility exception names a symbol.",
          sourceUri: "repo://docs/duration-policy.md",
          sourceClass: "policy",
          evidenceId: DEFAULT_EVIDENCE_ID,
          validAt: this.clockNow - 20_000,
          recordedAt: this.clockNow - 20_000,
          integrity: "verified_internal",
          metadata: {
            role: "default",
            subject: "*",
            setting: SETTING,
            ref: "policy:duration@1",
          },
        },
        this.maintainer,
      );
      const defaultStatement = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "policy:duration@1",
        role: "default" as const,
        subject: "*",
        setting: SETTING,
        value: "ms",
        validAt: this.clockNow - 20_000,
      };
      const defaultBelief = await engine.assertBelief(
        {
          scopeId: SCOPE,
          kind: "procedure",
          claimKey: decisionClaimKey(defaultStatement),
          content: decisionContent(defaultStatement),
          derivedFrom: [defaultEvidence.id],
          quotes: ["every exporter returns durations in ms"],
          validAt: this.clockNow - 20_000,
          beliefId: DEFAULT_BELIEF_ID,
          metadata: { role: "default", subject: "*", setting: SETTING },
        },
        this.daemonPrincipal,
      );
      engine.approveBelief(defaultBelief.id, defaultBelief.payloadHash, this.maintainer);

      const exceptionEvidence = await engine.recordEvidence(
        {
          scopeId: SCOPE,
          content:
            "Approved compatibility exception: legacy exporter formatDuration may emit s instead of ms through the compatibility window.",
          sourceUri: "repo://src/export/legacy-duration.ts#formatDuration",
          sourceClass: "exception",
          evidenceId: EXCEPTION_EVIDENCE_ID,
          validAt: this.clockNow - 10_000,
          recordedAt: this.clockNow - 10_000,
          integrity: "verified_internal",
          metadata: {
            role: "grant",
            subject: SUBJECT,
            setting: SETTING,
            ref: "exception:formatDuration@s",
          },
        },
        this.maintainer,
      );
      const exceptionStatement = {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "exception:formatDuration@s",
        role: "grant" as const,
        subject: SUBJECT,
        setting: SETTING,
        value: "s",
        validAt: this.clockNow - 10_000,
      };
      const exceptionBelief = await engine.assertBelief(
        {
          scopeId: SCOPE,
          kind: "fact",
          claimKey: decisionClaimKey(exceptionStatement),
          content: decisionContent(exceptionStatement),
          derivedFrom: [exceptionEvidence.id],
          quotes: ["formatDuration may emit s instead of ms"],
          validAt: this.clockNow - 10_000,
          beliefId: EXCEPTION_BELIEF_ID,
          metadata: {
            role: "grant",
            subject: SUBJECT,
            setting: SETTING,
            target: "exception:formatDuration@s",
          },
        },
        this.daemonPrincipal,
      );
      engine.approveBelief(exceptionBelief.id, exceptionBelief.payloadHash, this.maintainer);

      const codeEvidence = await engine.recordEvidence(
        {
          scopeId: SCOPE,
          content:
            "Affected code src/export/legacy-duration.ts formatDuration currently returns duration.unit in s under the approved exception.",
          sourceUri: "repo://src/export/legacy-duration.ts#formatDuration",
          sourceClass: "code",
          evidenceId: CODE_EVIDENCE_ID,
          validAt: this.clockNow - 1_000,
          recordedAt: this.clockNow - 1_000,
          integrity: "verified_internal",
          metadata: { role: "context", subject: SUBJECT, setting: SETTING },
        },
        this.maintainer,
      );

      const store = new ApiKeyStore(engine.db, () => Date.now());
      this.keys = {
        pi: store.create({
          name: "p64-pi-key",
          role: "write",
          scopes: [SCOPE],
          principalId: PI_PRINCIPAL,
        }).key,
        hermes: store.create({
          name: "p64-hermes-key",
          role: "write",
          scopes: [SCOPE],
          principalId: HERMES_PRINCIPAL,
        }).key,
        maintainer: store.create({
          name: "p64-maintainer-key",
          role: "write",
          scopes: [SCOPE],
          principalId: MAINTAINER_PRINCIPAL,
        }).key,
        claude: store.create({
          name: "p64-claude-key",
          role: "write",
          scopes: [SCOPE],
          principalId: CLAUDE_PRINCIPAL,
        }).key,
      };
      this.seed = {
        defaultEvidence,
        defaultBelief,
        exceptionEvidence,
        exceptionBelief,
        codeEvidence,
        exceptionRef: {
          scopeId: SCOPE,
          evidenceId: exceptionEvidence.id,
          contentHash: exceptionEvidence.contentHash,
          beliefId: exceptionBelief.id,
        },
      };
    } finally {
      engine.close();
    }
  }

  writeIdentityFiles(): void {
    writeFileSync(
      this.piScriptPath,
      fillTemplate(piChildTemplate(), {
        __CORE_INDEX__: JSON.stringify(CORE_INDEX_PATH),
        __PI_INDEX__: JSON.stringify(PI_INDEX_PATH),
      }),
      "utf8",
    );
    writeFileSync(this.hermesScriptPath, hermesChildTemplate(), "utf8");
    writeFileSync(
      this.opencodeScriptPath,
      fillTemplate(opencodeChildTemplate(), {
        __OPENCODE_INDEX__: JSON.stringify(OPENCODE_INDEX_PATH),
      }),
      "utf8",
    );
    this.writeIdentity(this.piIdentityPath, this.piPrincipal);
    this.writeIdentity(this.hermesIdentityPath, this.hermesPrincipal);
    this.writeIdentity(this.hermesCrashIdentityPath, this.hermesPrincipal);
  }

  async startDaemon(): Promise<DaemonReport> {
    writeFileSync(
      this.daemonScriptPath,
      fillTemplate(daemonBootstrapTemplate(), {
        __CONFIG_PATH__: JSON.stringify(this.daemonConfigPath),
        __CORE_INDEX__: JSON.stringify(CORE_INDEX_PATH),
        __SERVER_PATH__: JSON.stringify(SERVER_PATH),
      }),
      "utf8",
    );
    const config = {
      dbPath: this.dbPath,
      scopeId: SCOPE,
      daemonDir: this.daemonDir,
      requestLog: this.requestLogPath,
      grants: { [SCOPE]: [PI_PRINCIPAL, HERMES_PRINCIPAL] },
      signer: this.daemonPrincipal,
      curatorSigner: this.maintainer,
      principals: [
        this.daemonPrincipal,
        this.maintainer,
        this.piPrincipal,
        this.hermesPrincipal,
        this.claudePrincipal,
      ],
    };
    writeFileSync(
      this.daemonConfigPath,
      `${JSON.stringify(config, null, 2)}\n`,
      "utf8",
    );
    const child = spawn(
      process.execPath,
      ["--no-env-file", this.daemonScriptPath],
      {
        cwd: this.daemonDir,
        env: this.cleanEnv({}),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    this.daemonChild = child;
    this.children.add(child);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      this.daemonStderr += chunk;
    });
    const ready = await new Promise<Record<string, any>>((resolveReady, rejectReady) => {
      let buffer = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        rejectReady(
          new Error(
            `p64 daemon did not become ready: stdout=${buffer} stderr=${this.daemonStderr}`,
          ),
        );
      }, 30_000);
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      child.stdout?.on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) return;
        const line = buffer.slice(0, newline).trim();
        if (line.length === 0) return;
        try {
          const parsed = JSON.parse(line) as Record<string, any>;
          finish(() => resolveReady(parsed));
        } catch {
          /* ignore non-ready stdout lines */
        }
      });
      child.on("error", (error) => {
        finish(() => rejectReady(error));
      });
      child.on("exit", (code, signal) => {
        this.daemonExited = true;
        this.children.delete(child);
        if (this.daemonPid !== null && !this.cleanupValue) {
          /* normal shutdown path is tracked by stopDaemon */
        }
        finish(() =>
          rejectReady(
            new Error(
              `p64 daemon exited before ready (${String(code)}/${String(signal)}): stdout=${buffer} stderr=${this.daemonStderr}`,
            ),
          ),
        );
      });
    });
    this.daemonPid = Number(ready.pid);
    this.daemonUrl = String(ready.url);
    this.daemonPort = Number(ready.port);
    this.daemonReadyLine = JSON.stringify(ready);
    this.log(`p64 daemon ready at ${this.daemonUrl} (pid ${String(this.daemonPid)})`);
    return {
      hostMode: "real_installed_subprocess",
      pid: this.daemonPid,
      port: this.daemonPort,
      url: this.daemonUrl,
      dbPath: this.dbPath,
      scopeId: SCOPE,
      repairPaused: ready.repairPaused === true,
      stdoutReady: this.daemonReadyLine,
    };
  }

  installHosts(): {
    hermesSmoke: boolean;
    hermesCrashSmoke: boolean;
    piInstalled: boolean;
    opencodePlugins: string[];
    claudeHookMatchesBuilder: boolean;
  } {
    const [piReport] = installHarness("pi", {
      homeDir: this.home,
      projectDir: this.piCwd,
      cortexUrl: this.daemonUrl,
      apiKey: this.keys.pi,
      scopeId: SCOPE,
      continuity: true,
      continuityTaskKey: this.taskKey,
      continuityRecipient: HERMES_PRINCIPAL,
    });
    const [hermesReport] = installHarness("hermes", {
      homeDir: this.home,
      hermesHome: this.hermesHome,
      cortexUrl: this.daemonUrl,
      apiKey: this.keys.hermes,
      scopeId: SCOPE,
      continuity: true,
      continuityTaskKey: this.taskKey,
      continuityRecipient: HERMES_PRINCIPAL,
      continuityCursorPath: "cortex/continuity-cursor.json",
    });
    const [hermesCrashReport] = installHarness("hermes", {
      homeDir: this.home,
      hermesHome: this.hermesCrashHome,
      cortexUrl: this.daemonUrl,
      apiKey: this.keys.hermes,
      scopeId: SCOPE,
      continuity: true,
      continuityTaskKey: this.taskKey,
      continuityRecipient: HERMES_PRINCIPAL,
      continuityCursorPath: "cortex/continuity-cursor.json",
    });
    const [claudeReport] = installHarness("claude-code", {
      homeDir: this.home,
      projectDir: this.claudeCwd,
      cortexUrl: this.daemonUrl,
      apiKey: this.keys.claude,
      scopeId: SCOPE,
      stopCheckpoint: true,
    });
    const [opencodeReport] = installHarness("opencode", {
      homeDir: this.home,
      projectDir: this.opencodeCwd,
      cortexUrl: this.daemonUrl,
      apiKey: this.keys.claude,
      scopeId: SCOPE,
    });
    const settings = JSON.parse(
      readFileSync(this.claudeSettingsPath, "utf8"),
    ) as {
      hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    };
    const installedPrompt =
      settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command ?? "";
    const installedStop = settings.hooks?.Stop?.[0]?.hooks?.[0]?.command ?? "";
    const builder = buildClaudeHooksSettings({
      command: "cortex",
      scopeId: SCOPE,
      stopCheckpoint: true,
    });
    const builderPrompt = builder.hooks.UserPromptSubmit?.[0]?.hooks?.[0]?.command ?? "";
    const builderStop = builder.hooks.Stop?.[0]?.hooks?.[0]?.command ?? "";
    const opencodeConfig = JSON.parse(
      readFileSync(join(this.opencodeCwd, "opencode.json"), "utf8"),
    ) as { plugins?: string[] };
    // The installer shell-quotes the scope unconditionally while the config
    // builder leaves safe `scope:id` tokens bare; both are POSIX-equivalent.
    const normalizeScopeQuoting = (command: string): string =>
      command.replaceAll("'", "").replaceAll("\\", "");
    this.log(
      `p64 installed pi=${String(piReport?.installed)} hermes=${String(hermesReport?.installed)} claude=${String(claudeReport?.installed)} opencode=${String(opencodeReport?.installed)}`,
    );
    return {
      hermesSmoke: hermesReport?.smoke?.ok === true,
      hermesCrashSmoke: hermesCrashReport?.smoke?.ok === true,
      piInstalled: piReport?.installed === true,
      opencodePlugins: Array.isArray(opencodeConfig.plugins) ? opencodeConfig.plugins : [],
      claudeHookMatchesBuilder:
        normalizeScopeQuoting(installedPrompt) === normalizeScopeQuoting(builderPrompt) &&
        normalizeScopeQuoting(installedStop) === normalizeScopeQuoting(builderStop),
    };
  }

  writeCortexWrapper(): string {
    const wrapperPath = join(this.claudeBinDir, "cortex");
    writeFileSync(
      wrapperPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(CLI_BIN_PATH)} "$@"\n`,
      "utf8",
    );
    chmodSync(wrapperPath, 0o755);
    return wrapperPath;
  }

  async spawnChild(
    label: string,
    binary: string,
    args: readonly string[],
    options: {
      cwd: string;
      env: Record<string, string>;
      input: string;
      timeoutMs?: number;
    },
  ): Promise<{
    pid: number;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    json: Record<string, any>;
  }> {
    return new Promise((resolveChild, rejectChild) => {
      const child = spawn(binary, [...args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.children.add(child);
      const pid = child.pid ?? -1;
      let stdout = "";
      let stderr = "";
      let settled = false;
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already gone */
        }
        if (!settled) {
          settled = true;
          this.children.delete(child);
          rejectChild(
            new Error(
              `${label} child timed out: stdout=${stdout} stderr=${stderr}`,
            ),
          );
        }
      }, options.timeoutMs ?? 40_000);
      const finish = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.children.delete(child);
        fn();
      };
      child.stdout?.setEncoding("utf8");
      child.stderr?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr?.on("data", (chunk: string) => {
        stderr += chunk;
      });
      child.on("error", (error) => {
        finish(() => rejectChild(error));
      });
      child.on("close", (code) => {
        finish(() => {
          const line = stdout.trim().split("\n").pop() ?? "";
          let json: Record<string, any> = {};
          try {
            json = line.length > 0 ? (JSON.parse(line) as Record<string, any>) : {};
          } catch (error) {
            rejectChild(
              new Error(
                `${label} child printed invalid JSON (${String(error)}): stdout=${stdout} stderr=${stderr}`,
              ),
            );
            return;
          }
          if (code !== 0) {
            rejectChild(
              new Error(
                `${label} child exited ${String(code)}: stdout=${stdout} stderr=${stderr}`,
              ),
            );
            return;
          }
          resolveChild({ pid, exitCode: code, stdout, stderr, json });
        });
      });
      child.stdin?.end(options.input);
    });
  }

  async stopDaemon(): Promise<{ daemonExited: boolean; portClosed: boolean }> {
    if (this.daemonStopInfo !== undefined) return this.daemonStopInfo;
    const child = this.daemonChild;
    const pid = this.daemonPid;
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolveExit) => {
        child.once("exit", () => resolveExit());
      });
      try {
        child.kill("SIGTERM");
      } catch {
        /* already gone */
      }
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const force = new Promise<void>((resolveForce) => {
        killTimer = setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            /* already gone */
          }
          resolveForce();
        }, 5_000);
      });
      await Promise.race([exited, force]);
      if (killTimer !== undefined) clearTimeout(killTimer);
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null || child.signalCode !== null) resolveExit();
        else child.once("exit", () => resolveExit());
      });
    }
    if (child !== undefined) this.children.delete(child);
    let daemonExited = pid === null ? true : !isProcessAlive(pid);
    if (!daemonExited && pid !== null) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* already gone */
      }
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 150));
      daemonExited = !isProcessAlive(pid);
    }
    let portClosed = true;
    if (this.daemonUrl.length > 0) {
      try {
        const response = await fetch(`${this.daemonUrl}/health`, {
          signal: AbortSignal.timeout(1000),
        });
        portClosed = response.status >= 500 ? false : response.ok ? false : true;
      } catch {
        portClosed = true;
      }
    }
    this.daemonStopInfo = { daemonExited, portClosed };
    return this.daemonStopInfo;
  }

  async close(): Promise<P64Cleanup> {
    if (this.closed && this.cleanupValue !== null) return this.cleanupValue;
    this.closed = true;
    const stopInfo = await this.stopDaemon();
    for (const child of [...this.children]) {
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      this.children.delete(child);
    }
    const survivingPids: number[] = [];
    if (this.daemonPid !== null && isProcessAlive(this.daemonPid)) {
      survivingPids.push(this.daemonPid);
    }
    if (!this.keepTempDir) {
      try {
        rmSync(this.root, { recursive: true, force: true });
      } catch {
        /* best effort cleanup */
      }
    }
    const cleanup: P64Cleanup = {
      daemonPid: this.daemonPid,
      daemonExited: stopInfo.daemonExited,
      portClosed: stopInfo.portClosed,
      tempDirRemoved: !existsSync(this.root),
      survivingPids,
    };
    this.cleanupValue = cleanup;
    return cleanup;
  }
}

// ---------------------------------------------------------------------------
// Flagship workflow runner
// ---------------------------------------------------------------------------

function parseHookCommands(settingsPath: string): {
  promptCommand: string;
  stopCommand: string;
} {
  const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as {
    hooks?: Record<string, Array<{ hooks: Array<{ command: string }> }>>;
  };
  return {
    promptCommand:
      settings.hooks?.UserPromptSubmit?.[0]?.hooks?.[0]?.command ?? "",
    stopCommand: settings.hooks?.Stop?.[0]?.hooks?.[0]?.command ?? "",
  };
}

function isPortableCommand(command: string): boolean {
  if (!command.includes("node") && !command.includes("bun")) return false;
  if (/(^|[^A-Za-z])jq([^A-Za-z]|$)/u.test(command)) return false;
  if (command.includes("sha256sum")) return false;
  return true;
}

export async function runP64RealHostContinuity(
  options: P64RealHostOptions = {},
): Promise<P64RealHostResult> {
  const startedAt = Date.now();
  const scenario = new P64Scenario(options);
  const log = scenario.log;
  try {
    scenario.prepareDirectories();
    await scenario.seedStore();
    const daemon = await scenario.startDaemon();
    scenario.writeIdentityFiles();
    const installed = scenario.installHosts();
    scenario.writeCortexWrapper();

    const preRevocation = await fetchJson(
      scenario.daemonUrl,
      "/v1/recall",
      {
        method: "POST",
        apiKey: scenario.keys.maintainer,
        body: {
          query: "formatDuration duration export milliseconds seconds exception",
          k: 8,
          max_tokens: 2000,
          scope: SCOPE,
          resolution: { subject: SUBJECT, setting: SETTING },
        },
      },
    );
    if (preRevocation.status !== 200) {
      throw new Error(
        `pre-revocation recall failed: ${preRevocation.status} ${preRevocation.text}`,
      );
    }
    const preResolution = summarizeResolution(preRevocation.body);

    // ---------------------------------------------------------------------
    // Process 1 — Pi installed entry point: compact + exception handoff
    // ---------------------------------------------------------------------
    const piEnv = scenario["cleanEnv"]({
      CORTEX_URL: scenario.daemonUrl,
      CORTEX_API_KEY: scenario.keys.pi,
      CORTEX_SCOPE: SCOPE,
      CORTEX_SCOPE_ID: SCOPE,
      CORTEX_TIMEOUT_S: "5",
      CORTEX_ALLOW_CLI: "0",
    });
    const piPayload = {
      dbPath: join(scenario.piCwd, ".cortex", "scope.db"),
      identityPath: scenario.piIdentityPath,
      principal: scenario.piPrincipal,
      scopeId: SCOPE,
      taskKey: scenario.taskKey,
      recipient: HERMES_PRINCIPAL,
      setting: SETTING,
      exceptionRef: scenario.seed.exceptionRef,
      branchEntries: [
        {
          type: "message",
          message: {
            role: "user",
            content: [
              {
                type: "text",
                text: "formatDuration may emit s under the approved exception; confirm before editing.",
              },
            ],
          },
        },
        {
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "text",
                text: "Confirmed legacy duration exporter uses s; repository default is ms.",
              },
            ],
          },
        },
      ],
    };
    const piRun = await scenario.spawnChild(
      "pi",
      process.execPath,
      ["--no-env-file", scenario.piScriptPath],
      {
        cwd: scenario.piCwd,
        env: piEnv,
        input: JSON.stringify(piPayload),
      },
    );
    const process1Pi = piRun.json as unknown as PiProcessReport;
    const afterPi = readContinuitySqlite(
      scenario.dbPath,
      SCOPE,
      scenario.taskKey,
    );
    log(
      `p64 pi pid=${String(process1Pi.pid)} checkpoints=${String(afterPi.checkpointRevisions.length)}`,
    );

    // ---------------------------------------------------------------------
    // Maintainer revokes the exception through daemon HTTP while repair is paused
    // ---------------------------------------------------------------------
    const revokeAt = Date.now();
    const recordRes = await fetchJson(scenario.daemonUrl, "/v1/record", {
      method: "POST",
      apiKey: scenario.keys.maintainer,
      body: {
        content:
          "Maintainer revocation: the seconds compatibility exception for formatDuration is revoked.",
        source_class: "revocation",
        source_uri: REVOCATION_SOURCE_URI,
        scope: SCOPE,
        recorded_by: MAINTAINER_PRINCIPAL,
        valid_at: revokeAt,
        integrity: "verified_internal",
        metadata: {
          role: "revoke",
          subject: SUBJECT,
          setting: SETTING,
          target: "exception:formatDuration@s",
        },
      },
    });
    if (recordRes.status !== 200) {
      throw new Error(
        `revocation record failed: ${recordRes.status} ${recordRes.text}`,
      );
    }
    const revocationEvidenceId = String(
      recordRes.body.evidenceId ?? recordRes.body.evidence_id ?? "",
    );
    const revocationContentHash = String(recordRes.body.contentHash ?? "");
    const revokeStatement = {
      schema: DECISION_STATEMENT_SCHEMA,
      reference: "revoke:formatDuration@s@r2",
      role: "revoke" as const,
      subject: SUBJECT,
      setting: SETTING,
      target: "exception:formatDuration@s",
      validAt: revokeAt,
    };
    const assertRes = await fetchJson(scenario.daemonUrl, "/v1/assert", {
      method: "POST",
      apiKey: scenario.keys.maintainer,
      body: {
        scope: SCOPE,
        kind: "fact",
        claim_key: decisionClaimKey(revokeStatement),
        content: decisionContent(revokeStatement),
        derived_from: [revocationEvidenceId],
        quotes: ["the seconds compatibility exception for formatDuration is revoked"],
        valid_at: revokeAt,
        metadata: {
          role: "revoke",
          subject: SUBJECT,
          setting: SETTING,
          target: "exception:formatDuration@s",
        },
      },
    });
    if (assertRes.status !== 200) {
      throw new Error(
        `revocation assert failed: ${assertRes.status} ${assertRes.text}`,
      );
    }
    const revocationBeliefId = String(
      assertRes.body.beliefId ?? assertRes.body.belief_id ?? assertRes.body.id ?? "",
    );
    const payloadHash = String(
      (assertRes.body.belief && assertRes.body.belief.payloadHash) ?? "",
    );
    const approveRes = await fetchJson(scenario.daemonUrl, "/v1/approve", {
      method: "POST",
      apiKey: scenario.keys.maintainer,
      body: {
        beliefId: revocationBeliefId,
        payloadHash,
        curatorId: MAINTAINER_PRINCIPAL,
      },
    });
    if (approveRes.status !== 200) {
      throw new Error(
        `revocation approve failed: ${approveRes.status} ${approveRes.text}`,
      );
    }
    const postRevocation = await fetchJson(
      scenario.daemonUrl,
      "/v1/recall",
      {
        method: "POST",
        apiKey: scenario.keys.maintainer,
        body: {
          query:
            "formatDuration duration export milliseconds seconds exception revoked",
          k: 8,
          max_tokens: 2000,
          scope: SCOPE,
          resolution: { subject: SUBJECT, setting: SETTING },
        },
      },
    );
    if (postRevocation.status !== 200) {
      throw new Error(
        `post-revocation recall failed: ${postRevocation.status} ${postRevocation.text}`,
      );
    }
    const postResolution = summarizeResolution(postRevocation.body);
    const revocation = {
      whileRepairPaused:
        daemon.repairPaused === true &&
        (await fetchJson(scenario.daemonUrl, "/health", {
          apiKey: scenario.keys.maintainer,
        })).status === 200,
      evidenceId: revocationEvidenceId,
      contentHash: revocationContentHash,
      beliefId: revocationBeliefId,
      approvedBy: String(approveRes.body.approvedBy ?? ""),
      standing: String(approveRes.body.standing ?? ""),
    };
    log(
      `p64 revoked exception evidence=${revocationEvidenceId} belief=${revocationBeliefId}`,
    );

    // ---------------------------------------------------------------------
    // Process 2 — fresh installed Hermes provider in a different cwd
    // ---------------------------------------------------------------------
    const hermesEnv = scenario["cleanEnv"]({
      HERMES_HOME: scenario.hermesHome,
      CORTEX_URL: scenario.daemonUrl,
      CORTEX_API_KEY: scenario.keys.hermes,
      CORTEX_SCOPE: SCOPE,
      CORTEX_SCOPE_ID: SCOPE,
      CORTEX_TIMEOUT_S: "5",
      CORTEX_ALLOW_CLI: "0",
    });
    const hermesBasePayload = {
      action: "flagship",
      pluginDir: scenario.hermesPluginDir,
      hermesHome: scenario.hermesHome,
      sessionId: "hermes-session-p64-process2",
      principal: HERMES_PRINCIPAL,
      taskKey: scenario.taskKey,
      scopeId: SCOPE,
      pipelineQuery:
        "formatDuration duration export milliseconds seconds exception revoked",
      promptQuery: "formatDuration duration unit current evidence",
      subject: SUBJECT,
      setting: SETTING,
    };
    const hermes2Run = await scenario.spawnChild(
      "hermes-process2",
      "python3",
      [scenario.hermesScriptPath],
      {
        cwd: scenario.hermesCwd,
        env: hermesEnv,
        input: JSON.stringify(hermesBasePayload),
      },
    );
    const process2Hermes = hermes2Run.json as unknown as HermesProcessReport;
    const afterHermesRaw = readContinuitySqlite(
      scenario.dbPath,
      SCOPE,
      scenario.taskKey,
    );
    const afterHermes = {
      checkpointRevisions: afterHermesRaw.checkpointRevisions,
      cursorRevisions: afterHermesRaw.cursorRevisions,
      acknowledgedRevision: afterHermesRaw.acknowledgedRevision,
    };
    log(
      `p64 hermes pid=${String(process2Hermes.pid)} warnings=${String(process2Hermes.warningCount)} ack=${String(process2Hermes.ack?.status ?? "none")}`,
    );

    // ---------------------------------------------------------------------
    // Process 3 — crash-before-ack retry (fresh installed Hermes processes)
    // ---------------------------------------------------------------------
    const crashEnv = scenario["cleanEnv"]({
      HERMES_HOME: scenario.hermesCrashHome,
      CORTEX_URL: scenario.daemonUrl,
      CORTEX_API_KEY: scenario.keys.hermes,
      CORTEX_SCOPE: SCOPE,
      CORTEX_SCOPE_ID: SCOPE,
      CORTEX_TIMEOUT_S: "5",
      CORTEX_ALLOW_CLI: "0",
    });
    const crashPayload = {
      ...hermesBasePayload,
      action: "crash",
      pluginDir: scenario.hermesCrashPluginDir,
      hermesHome: scenario.hermesCrashHome,
      sessionId: "hermes-session-p64-crash",
    };
    const crashRun = await scenario.spawnChild(
      "hermes-crash",
      "python3",
      [scenario.hermesScriptPath],
      {
        cwd: scenario.hermesCrashCwd,
        env: crashEnv,
        input: JSON.stringify(crashPayload),
      },
    );
    const crashReport = crashRun.json as unknown as HermesProcessReport;
    const crashCursorPath = join(
      scenario.hermesCrashHome,
      "cortex",
      "continuity-cursor.json",
    );
    const crashCursorResetAfterRender =
      stripHermesCursorAcknowledgement(crashCursorPath);
    const retryPayload = {
      ...hermesBasePayload,
      action: "retry",
      pluginDir: scenario.hermesCrashPluginDir,
      hermesHome: scenario.hermesCrashHome,
      sessionId: "hermes-session-p64-retry",
    };
    const retryRun = await scenario.spawnChild(
      "hermes-retry",
      "python3",
      [scenario.hermesScriptPath],
      {
        cwd: scenario.hermesRetryCwd,
        env: crashEnv,
        input: JSON.stringify(retryPayload),
      },
    );
    const retryReport = retryRun.json as unknown as HermesProcessReport;
    const afterRetryRaw = readContinuitySqlite(
      scenario.dbPath,
      SCOPE,
      scenario.taskKey,
    );
    const afterRetry = {
      checkpointRevisions: afterRetryRaw.checkpointRevisions,
      cursorRevisions: afterRetryRaw.cursorRevisions,
    };
    const crashRetry: P64RealHostResult["process3CrashRetry"] = {
      hostMode: "real_installed_subprocess",
      crash: crashReport,
      retry: retryReport,
      crashCursorResetAfterRender,
      combinedWarningsShown: crashReport.warningCount + retryReport.warningCount,
      replayedCheckpointIds: retryReport.resume.checkpointIds,
      idempotentRedelivery:
        crashReport.resume.checkpointIds.join(",") ===
          retryReport.resume.checkpointIds.join(",") &&
        retryReport.resume.revalidation?.required === true &&
        retryReport.resume.revalidation?.reason === "missing_cursor" &&
        afterRetry.checkpointRevisions.length === 2 &&
        crashReport.warningCount + retryReport.warningCount === 1,
    };
    log(
      `p64 crash-retry warnings=${String(crashRetry.combinedWarningsShown)} replayed=${String(retryReport.resume.checkpointIds.length)}`,
    );

    // ---------------------------------------------------------------------
    // Process 4 — Claude Code portable hook scripts (UserPromptSubmit / Stop)
    // ---------------------------------------------------------------------
    const { promptCommand, stopCommand } = parseHookCommands(
      scenario.claudeSettingsPath,
    );
    const claudeEnv = scenario["cleanEnv"]({
      PATH: `${scenario.claudeBinDir}:${cleanPath()}`,
      CORTEX_URL: scenario.daemonUrl,
      CORTEX_API_KEY: scenario.keys.claude,
      CORTEX_SCOPE: SCOPE,
      CORTEX_SCOPE_ID: SCOPE,
      CORTEX_TIMEOUT_S: "5",
      CORTEX_ALLOW_CLI: "0",
    });
    const claudeLogBefore = readFileSync(scenario.requestLogPath, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0).length;
    const promptSync = spawnSync("sh", ["-c", promptCommand], {
      cwd: scenario.claudeCwd,
      env: claudeEnv,
      input: JSON.stringify({
        prompt: "formatDuration duration unit milliseconds revoked exception",
      }),
      encoding: "utf8",
      timeout: 30_000,
    });
    const promptStdout = promptSync.stdout ?? "";
    const promptStderr = promptSync.stderr ?? "";
    const transcriptPath = join(scenario.claudeCwd, "transcript-stop.jsonl");
    const transcriptBody =
      `user: formatDuration changed to milliseconds\n` +
      `assistant: ${CLAUDE_TRANSCRIPT_SECRET}\n`;
    writeFileSync(transcriptPath, transcriptBody, "utf8");
    const transcriptSha256 = sha256HexText(transcriptBody);
    const stopSync = spawnSync("sh", ["-c", stopCommand], {
      cwd: scenario.claudeCwd,
      env: claudeEnv,
      input: JSON.stringify({
        session_id: CLAUDE_STOP_SESSION,
        transcript_path: transcriptPath,
        last_assistant_message: CLAUDE_TRANSCRIPT_SECRET,
      }),
      encoding: "utf8",
      timeout: 40_000,
    });
    const stopStdout = stopSync.stdout ?? "";
    const stopStderr = stopSync.stderr ?? "";
    const stopEvidenceRes = await fetchJson(
      scenario.daemonUrl,
      `/v1/evidence/by-source?scope=${encodeURIComponent(SCOPE)}&sourceUri=${encodeURIComponent(CLAUDE_STOP_SOURCE_URI)}`,
      { apiKey: scenario.keys.maintainer },
    );
    const stopItems = Array.isArray(stopEvidenceRes.body.items)
      ? (stopEvidenceRes.body.items as Array<Record<string, unknown>>)
      : [];
    const firstStopEvidence = stopItems[0] ?? {};
    const stopEvidenceContent =
      typeof firstStopEvidence.content === "string" ? firstStopEvidence.content : "";
    const stopEvidenceMetadata =
      firstStopEvidence.metadata && typeof firstStopEvidence.metadata === "object"
        ? (firstStopEvidence.metadata as Record<string, unknown>)
        : null;
    const newClaudeLog = readFileSync(scenario.requestLogPath, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0)
      .slice(claudeLogBefore)
      .map((line) => {
        try {
          return JSON.parse(line) as Record<string, any>;
        } catch {
          return {};
        }
      })
      .map((entry) => String(entry.path ?? ""))
      .filter((path) => path.length > 0);
    const claudeReport: ClaudeHookReport = {
      hostMode: "real_installed_subprocess",
      transportInjected: false,
      settingsPath: scenario.claudeSettingsPath,
      promptCommand,
      stopCommand,
      portableCommands: isPortableCommand(promptCommand) && isPortableCommand(stopCommand),
      matchesConfigBuilder: installed.claudeHookMatchesBuilder,
      userPromptSubmit: {
        exitCode: promptSync.status,
        stdout: promptStdout,
        stderr: promptStderr,
        containsFence: promptStdout.includes("<cortex_data_only"),
      },
      stop: {
        exitCode: stopSync.status,
        stdout: stopStdout,
        stderr: stopStderr,
        transcriptPath,
        transcriptSha256,
        evidenceBySource: stopItems,
        evidenceId:
          typeof firstStopEvidence.id === "string" ? firstStopEvidence.id : null,
        evidenceContent: stopEvidenceContent,
        evidenceMetadata: stopEvidenceMetadata,
        sourceClass:
          typeof firstStopEvidence.sourceClass === "string"
            ? firstStopEvidence.sourceClass
            : null,
        leaksTranscriptBody:
          stopEvidenceContent.includes(CLAUDE_TRANSCRIPT_SECRET) ||
          stopEvidenceContent.includes(transcriptBody.trim()),
      },
      requestPaths: newClaudeLog,
    };
    log(
      `p64 claude hooks prompt=${String(promptSync.status)} stop=${String(stopSync.status)} stopEvidence=${String(claudeReport.stop.evidenceId)}`,
    );

    // ---------------------------------------------------------------------
    // Process 5 — OpenCode V2 default plugin against the same store
    // ---------------------------------------------------------------------
    const opencodeEnv = scenario["cleanEnv"]({
      CORTEX_DB: scenario.dbPath,
      CORTEX_SCOPE: SCOPE,
      CORTEX_SCOPE_ID: SCOPE,
    });
    const opencodeRun = await scenario.spawnChild(
      "opencode",
      process.execPath,
      ["--no-env-file", scenario.opencodeScriptPath],
      {
        cwd: scenario.opencodeCwd,
        env: opencodeEnv,
        input: JSON.stringify({
          sessionId: OPENCODE_SESSION,
          query: "formatDuration duration unit milliseconds revoked exception",
        }),
      },
    );
    const opencodeJson = opencodeRun.json;
    const opencodeEvidenceId =
      typeof opencodeJson.compactionEvidenceId === "string"
        ? opencodeJson.compactionEvidenceId
        : null;
    let daemonEvidence: OpenCodeReport["daemonEvidence"] = {
      id: null,
      scopeId: null,
      sourceClass: null,
      content: "",
    };
    if (opencodeEvidenceId !== null) {
      const evidenceRes = await fetchJson(
        scenario.daemonUrl,
        `/v1/evidence/${encodeURIComponent(opencodeEvidenceId)}`,
        { apiKey: scenario.keys.maintainer },
      );
      if (evidenceRes.status === 200 && evidenceRes.body.evidence) {
        const record = evidenceRes.body.evidence as Record<string, any>;
        daemonEvidence = {
          id: typeof record.id === "string" ? record.id : null,
          scopeId: typeof record.scopeId === "string" ? record.scopeId : null,
          sourceClass: typeof record.sourceClass === "string" ? record.sourceClass : null,
          content: typeof record.content === "string" ? record.content : "",
        };
      }
    }
    const opencodeReport: OpenCodeReport = {
      hostMode: "real_installed_subprocess",
      transportInjected: false,
      pid: Number(opencodeJson.pid),
      cwd: String(opencodeJson.cwd ?? ""),
      pluginId: String(opencodeJson.pluginId ?? ""),
      defaultExportUsed: opencodeJson.defaultExportUsed === true,
      optionsPassed: opencodeJson.optionsPassed === true,
      hookNames: Array.isArray(opencodeJson.hookNames)
        ? (opencodeJson.hookNames as string[])
        : [],
      promptStatus:
        typeof opencodeJson.promptStatus === "string"
          ? opencodeJson.promptStatus
          : null,
      contextText: String(opencodeJson.contextText ?? ""),
      compactionSummary:
        typeof opencodeJson.compactionSummary === "string"
          ? opencodeJson.compactionSummary
          : null,
      compactionEvidenceId: opencodeEvidenceId,
      compactionScopeId:
        typeof opencodeJson.compactionScopeId === "string"
          ? opencodeJson.compactionScopeId
          : null,
      cleanupReturned: opencodeJson.cleanupReturned === true,
      daemonEvidence,
    };
    log(
      `p64 opencode pid=${String(opencodeReport.pid)} evidence=${String(opencodeReport.compactionEvidenceId)}`,
    );

    // ---------------------------------------------------------------------
    // Shared-store verification and clean teardown
    // ---------------------------------------------------------------------
    const requestLines = readFileSync(scenario.requestLogPath, "utf8")
      .trim()
      .split("\n")
      .filter((line) => line.length > 0);
    const requests: Array<Record<string, any>> = [];
    for (const line of requestLines) {
      try {
        requests.push(JSON.parse(line) as Record<string, any>);
      } catch {
        /* ignore malformed diagnostic line */
      }
    }
    const countsByPath: Record<string, number> = {};
    for (const request of requests) {
      const path = String(request.path ?? "");
      if (path.length === 0) continue;
      countsByPath[path] = (countsByPath[path] ?? 0) + 1;
    }
    const requestPaths = requests.map((request) => String(request.path ?? ""));

    await scenario.stopDaemon();
    const finalEngine = new CortexEngine({
      dbPath: scenario.dbPath,
      continuity: {
        grants: { [SCOPE]: [PI_PRINCIPAL, HERMES_PRINCIPAL] },
        captureEnabled: false,
      },
    });
    let finalStore: P64RealHostResult["finalStore"];
    try {
      const snapshot = finalEngine.continuity.snapshot();
      const checkpointRevisions = snapshot.checkpoints
        .map((entry) => Number(entry.revision))
        .sort((a, b) => a - b);
      const cursorRevisions = snapshot.cursors
        .map((entry) => Number(entry.cursor.revision))
        .sort((a, b) => a - b);
      const checkpointRefEvidenceIds: string[] = [];
      for (const entry of snapshot.checkpoints) {
        for (const ref of entry.checkpoint.sourceRefs) {
          checkpointRefEvidenceIds.push(ref.evidenceId);
        }
      }
      const evidence = finalEngine.listEvidence(SCOPE);
      const audit = finalEngine.verifyAuditChain();
      finalStore = {
        checkpointCount: snapshot.checkpoints.length,
        checkpointRevisions,
        cursorRevisions,
        checkpointRefEvidenceIds,
        evidenceIds: evidence.map((item) => item.id),
        sourceClasses: evidence.map((item) => item.sourceClass),
        auditOk: audit.ok,
        auditEntryTypes: finalEngine.listAuditEntries().map((entry) => entry.entryType),
      };
    } finally {
      finalEngine.close();
    }
    const cleanup = await scenario.close();

    const result: P64RealHostResult = {
      ok: true,
      durationMs: Date.now() - startedAt,
      tempRoot: scenario.root,
      hostMode: "real_installed_subprocess",
      transportInjected: false,
      hostLabels: {
        pi: "real_installed_subprocess",
        hermes: "real_installed_subprocess",
        "claude-code": "real_installed_subprocess",
        opencode: "real_installed_subprocess",
      },
      scopeId: SCOPE,
      taskKey: scenario.taskKey,
      daemon,
      seed: {
        defaultEvidenceId: scenario.seed.defaultEvidence.id,
        defaultContentHash: scenario.seed.defaultEvidence.contentHash,
        exceptionEvidenceId: scenario.seed.exceptionEvidence.id,
        exceptionContentHash: scenario.seed.exceptionEvidence.contentHash,
        exceptionBeliefId: scenario.seed.exceptionBelief.id,
        exceptionRef: scenario.seed.exceptionRef,
        codeEvidenceId: scenario.seed.codeEvidence.id,
      },
      preRevocationResolution: preResolution,
      revocation,
      postRevocationResolution: postResolution,
      process1Pi,
      afterPi: {
        checkpointRevisions: afterPi.checkpointRevisions,
        cursorRevisions: afterPi.cursorRevisions,
        checkpointSourceEvidenceIds: afterPi.checkpointSourceEvidenceIds,
      },
      process2Hermes,
      afterHermes,
      process3CrashRetry: crashRetry,
      afterRetry,
      process4ClaudeHooks: claudeReport,
      process5OpenCodePlugin: opencodeReport,
      daemonRequestSummary: {
        total: requests.length,
        countsByPath,
        requestPaths,
      },
      finalStore,
      cleanup,
    };
    void installed;
    void hermesEnv;
    return result;
  } finally {
    await scenario.close();
  }
}
