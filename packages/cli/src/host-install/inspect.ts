/** Read-only host-install scanner + conservative legacy cleanup planner. */
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
} from "node:fs";
import { delimiter, join } from "node:path";

import {
  P96_MANAGED_MARKER,
  P96_SETUP_MANIFEST_PATH,
  P96_SETUP_OWNERSHIP_SCHEMA,
} from "../p96-setup-plan.ts";
import { atomicRemoveFile, atomicWriteFile } from "./atomic-file.ts";
import {
  prepareTomlCortexText,
  validateTomlText,
  type TomlCortexBlock,
} from "./toml-config.ts";

export interface HostInstallFinding {
  host: string;
  kind: string;
  path: string;
  state: "legacy" | "stale" | "partial" | "drifted" | "corrupt" | "modern" | "healthy";
  fragments: string[];
  reason: string;
  remediation: string[];
  required: boolean;
}

export interface HostInstallManifestStatus {
  path: string;
  status: "missing" | "valid" | "stale" | "corrupt";
  schema?: string;
  error?: string;
}

export interface HostInstallReport {
  ok: boolean;
  manifest: HostInstallManifestStatus;
  findings: HostInstallFinding[];
  legacy: HostInstallFinding[];
  stale: HostInstallFinding[];
  partial: HostInstallFinding[];
  drifted: HostInstallFinding[];
  corrupt: HostInstallFinding[];
  healthy: HostInstallFinding[];
  remediation: string[];
}

export interface HostInstallContext {
  homeDir: string;
  cwd: string;
  hermesHome: string;
  env?: Record<string, string | undefined>;
}

export interface LegacyFileAction {
  path: string;
  action: "update" | "remove" | "unchanged";
  reason?: string;
  host?: string;
  source?: "legacy";
}

export interface LegacyUninstallOutcome {
  ok: boolean;
  found: boolean;
  files: LegacyFileAction[];
  refused: Array<{ path: string; reason: string }>;
  writes: number;
  removed: string[];
}

const UNINSTALL_HINT = "Run `cortex uninstall --preview` to inspect, then `cortex uninstall` to remove legacy Cortex wiring.";
const HERMES_PROVIDER_FILES = [
  "__init__.py",
  "client.py",
  "p58_continuity.py",
  "p75_proof.py",
  "config_schema.py",
  "cli.py",
  "plugin.yaml",
  "README.md",
  "plugin-catalog-entry.yaml",
] as const;

const CORTEX_PREACTION = "preaction check --envelope";
const CORTEX_PI_EXTENSION = "@mocaos/cortex-pi";
const CORTEX_OPENCODE_PLUGIN = "@mocaos/cortex-opencode";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function isCortexHookObject(value: unknown): boolean {
  if (!isRecord(value) || value.type !== "command" || typeof value.command !== "string") {
    return false;
  }
  const command = value.command;
  if (command.includes(CORTEX_PREACTION)) return true;
  if (command.includes("cannot") || command.includes("failed yesterday")) return false;
  if (command.includes("cortex recall")) {
    if (command.includes("project standing brief")) return true;
    if (/--query\s+["']?(?:prompt|\$q|\$\{?prompt\b)/u.test(command)) return true;
  }
  if (command.includes("cortex record")) {
    if (
      command.includes("claude_code_compaction_checkpoint") ||
      command.includes("claude_code_session_checkpoint") ||
      command.includes("session_checkpoint")
    ) {
      return true;
    }
  }
  return false;
}

function isCortexPreToolUseHook(value: unknown): boolean {
  return (
    isRecord(value) &&
    value.type === "command" &&
    typeof value.command === "string" &&
    value.command.includes(CORTEX_PREACTION)
  );
}

function executablePath(command: string, env: Record<string, string | undefined>): boolean {
  const first = command.trim().split(/\s+/u)[0]?.replace(/^["']|["']$/gu, "") ?? "";
  if (!first) return true;
  if (first.startsWith("/")) {
    try {
      const stats = statSync(first);
      return stats.isFile() && (stats.mode & 0o111) !== 0;
    } catch {
      return false;
    }
  }
  if (!first.includes("/")) {
    const pathEnv = env.PATH ?? process.env.PATH ?? "";
    for (const dir of pathEnv.split(delimiter)) {
      if (!dir) continue;
      try {
        const stats = statSync(join(dir, first));
        if (stats.isFile() && (stats.mode & 0o111) !== 0) return true;
      } catch {
        /* keep searching */
      }
    }
    // Bare command names (e.g. `cortex`, `node`) are never treated as stale.
    return true;
  }
  try {
    const stats = statSync(first);
    return stats.isFile() && (stats.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function firstBrokenCommand(
  commands: readonly string[],
  env: Record<string, string | undefined>,
): string | undefined {
  for (const command of commands) {
    const first = command.trim().split(/\s+/u)[0]?.replace(/^["']|["']$/gu, "") ?? "";
    if (!first.startsWith("/") && !first.includes("/")) continue;
    if (!executablePath(first, env)) return first;
  }
  return undefined;
}

function hookCommandsFromSettings(doc: Record<string, unknown>): string[] {
  const commands: string[] = [];
  const hooks = doc.hooks;
  if (!isRecord(hooks)) return commands;
  for (const value of Object.values(hooks)) {
    if (!Array.isArray(value)) continue;
    for (const entry of value) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
      for (const hook of entry.hooks) {
        if (isRecord(hook) && hook.type === "command" && typeof hook.command === "string") {
          commands.push(hook.command);
        }
      }
    }
  }
  return commands;
}

function isCortexServer(name: string, value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (name === "cortex-local") {
    const args = Array.isArray(value.args)
      ? value.args.filter((item): item is string => typeof item === "string")
      : [];
    if (args.some((arg) => arg.includes("@mocaos/cortex-mcp") || arg.includes("cortex-mcp"))) {
      return true;
    }
    if (isRecord(value.env) && ("CORTEX_DB" in value.env || "CORTEX_SCOPE" in value.env)) {
      return true;
    }
    return typeof value.command === "string" && value.command.includes("cortex");
  }
  if (name === "cortex") {
    const url = typeof value.url === "string" ? value.url : "";
    const headers = isRecord(value.headers) ? value.headers : {};
    const hasApiHeader = Object.keys(headers).some((key) => /x-api-key/iu.test(key));
    if (!url) return false;
    let loopback = false;
    try {
      const parsed = new URL(url);
      loopback = ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname);
    } catch {
      loopback = url.includes("127.0.0.1") || url.includes("localhost");
    }
    if (!url.includes("/mcp")) return false;
    return loopback || hasApiHeader || value.type === "http";
  }
  return false;
}

function readJsonFile(path: string): {
  exists: boolean;
  text: string;
  parsed?: Record<string, unknown>;
  error?: string;
} {
  if (!existsSync(path)) return { exists: false, text: "" };
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return { exists: true, text: "", error: `unreadable: ${String(error)}` };
  }
  if (text.trim().length === 0) return { exists: true, text, parsed: {} };
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed)) {
      return { exists: true, text, error: "top-level JSON must be an object" };
    }
    return { exists: true, text, parsed };
  } catch (error) {
    return { exists: true, text, error: `invalid JSON (parse error: ${String(error)})` };
  }
}

function inspectManifest(cwd: string): {
  status: HostInstallManifestStatus;
  findings: HostInstallFinding[];
  malformed: boolean;
} {
  const path = join(cwd, P96_SETUP_MANIFEST_PATH);
  if (!existsSync(path)) {
    return { status: { path, status: "missing" }, findings: [], malformed: false };
  }
  let raw = "";
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    return {
      status: { path, status: "corrupt", error: `unreadable: ${String(error)}` },
      findings: [
        {
          host: "project",
          kind: "manifest",
          path,
          state: "corrupt",
          fragments: [],
          reason: `corrupt-manifest: setup-manifest is unreadable (${String(error)})`,
          remediation: [
            "Back up or repair .cortex/setup-manifest.json, then run `cortex uninstall --preview` and `cortex uninstall`.",
          ],
          required: true,
        },
      ],
      malformed: true,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return {
      status: { path, status: "corrupt", error: `invalid JSON (parse error: ${String(error)})` },
      findings: [
        {
          host: "project",
          kind: "manifest",
          path,
          state: "corrupt",
          fragments: [],
          reason: `corrupt-manifest: setup-manifest is invalid JSON (parse error)`,
          remediation: ["Run `cortex uninstall --preview`, then `cortex uninstall` to clear the corrupt manifest and legacy wiring."],
          required: true,
        },
      ],
      malformed: true,
    };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.files)) {
    return {
      status: { path, status: "corrupt", error: "manifest shape is invalid" },
      findings: [
        {
          host: "project",
          kind: "manifest",
          path,
          state: "corrupt",
          fragments: [],
          reason: "corrupt-manifest: setup-manifest has invalid shape (malformed files array)",
          remediation: ["Run `cortex uninstall --preview`, then `cortex uninstall` to clear the corrupt manifest."],
          required: true,
        },
      ],
      malformed: true,
    };
  }
  const schema = typeof parsed.schema === "string" ? parsed.schema : undefined;
  if (schema !== P96_SETUP_OWNERSHIP_SCHEMA) {
    return {
      status: {
        path,
        status: "stale",
        ...(schema !== undefined ? { schema } : {}),
        error: "legacy or unknown manifest schema",
      },
      findings: [
        {
          host: "project",
          kind: "manifest",
          path,
          state: "stale",
          fragments: [],
          reason: `stale-manifest: unsupported ownership schema ${schema ?? "(missing)"}`,
          remediation: ["Run `cortex uninstall --preview`, then `cortex uninstall` and re-run `cortex setup --apply`."],
          required: true,
        },
      ],
      malformed: false,
    };
  }
  return {
    status: { path, status: "valid", schema },
    findings: [],
    malformed: false,
  };
}

function legacyFinding(
  host: string,
  kind: string,
  path: string,
  fragments: string[],
  reason: string,
  required = false,
): HostInstallFinding {
  return {
    host,
    kind,
    path,
    state: required ? "stale" : "legacy",
    fragments,
    reason,
    remediation: [UNINSTALL_HINT, `Run \`cortex uninstall\` to remove legacy Cortex entries from ${path}.`],
    required,
  };
}

export function scanHostInstalls(ctx: HostInstallContext): HostInstallReport {
  const env = ctx.env ?? process.env;
  const findings: HostInstallFinding[] = [];
  const manifest = inspectManifest(ctx.cwd);
  findings.push(...manifest.findings);

  const rawAdd = (finding: HostInstallFinding): void => {
    findings.push(finding);
  };
  const corrupt = (host: string, kind: string, path: string, detail: string): void => {
    rawAdd({
      host,
      kind,
      path,
      state: "corrupt",
      fragments: [],
      reason: `corrupt-state: ${path} is invalid (${detail})`,
      remediation: [
        `Repair or move ${path} (invalid JSON/state), then run \`cortex uninstall --preview\` and \`cortex uninstall\`.`,
      ],
      required: true,
    });
  };
  const inspectJsonConfig = (
    host: string,
    kind: string,
    path: string,
    detect: (doc: Record<string, unknown>) => { fragments: string[]; commands: string[] },
  ): void => {
    const read = readJsonFile(path);
    if (!read.exists) return;
    if (read.error !== undefined || read.parsed === undefined) {
      corrupt(host, kind, path, read.error ?? "parse error");
      return;
    }
    const detected = detect(read.parsed);
    if (detected.fragments.length === 0) return;
    const broken = firstBrokenCommand(detected.commands, env);
    if (broken !== undefined) {
      rawAdd({
        host,
        kind,
        path,
        state: "stale",
        fragments: detected.fragments,
        reason: `stale-path: binary ${broken} is missing or not executable`,
        remediation: [
          `Make ${broken} executable or run \`cortex uninstall\` to remove the stale Cortex wiring from ${path}.`,
        ],
        required: true,
      });
      return;
    }
    const reason =
      kind === "hooks" ? "legacy-unmarked-cortex" : "legacy-mcp-server";
    rawAdd(legacyFinding(host, kind, path, detected.fragments, reason, false));
  };

  // Claude Code hooks + MCP
  const seen = new Set<string>();
  for (const path of [
    join(ctx.homeDir, ".claude", "settings.json"),
    join(ctx.cwd, ".claude", "settings.json"),
  ]) {
    if (seen.has(path)) continue;
    seen.add(path);
    inspectJsonConfig("claude-code", "hooks", path, (doc) => {
      const fragments: string[] = [];
      const commands = hookCommandsFromSettings(doc);
      const hooks = doc.hooks;
      if (isRecord(hooks)) {
        for (const [event, groups] of Object.entries(hooks)) {
          if (!Array.isArray(groups)) continue;
          let hasCortex = false;
          for (const entry of groups) {
            if (!isRecord(entry) || !Array.isArray(entry.hooks)) continue;
            if (
              entry.managedBy === P96_MANAGED_MARKER ||
              entry.hooks.some((hook) => isCortexHookObject(hook))
            ) {
              hasCortex = true;
            }
          }
          if (hasCortex) fragments.push(`hooks.${event}`);
        }
      }
      if (doc.cortexManaged === P96_MANAGED_MARKER) fragments.push("cortexManaged");
      return { fragments, commands };
    });
  }
  for (const path of [join(ctx.cwd, ".mcp.json"), join(ctx.homeDir, ".mcp.json")]) {
    if (seen.has(path)) continue;
    seen.add(path);
    inspectJsonConfig("claude-code", "config", path, (doc) => {
      const fragments: string[] = [];
      const commands: string[] = [];
      const servers = isRecord(doc.mcpServers) ? doc.mcpServers : {};
      for (const key of ["cortex", "cortex-local"]) {
        if (key in servers && isCortexServer(key, servers[key])) {
          fragments.push(`mcpServers.${key}`);
          const server = servers[key];
          if (isRecord(server) && typeof server.command === "string") {
            commands.push(server.command);
          }
        }
      }
      return { fragments, commands };
    });
  }

  // OpenCode
  for (const path of [
    join(ctx.cwd, "opencode.json"),
    join(ctx.homeDir, ".config", "opencode", "opencode.json"),
  ]) {
    if (seen.has(path)) continue;
    seen.add(path);
    inspectJsonConfig("opencode", "config", path, (doc) => {
      const fragments: string[] = [];
      const commands: string[] = [];
      const mcp = isRecord(doc.mcp) ? doc.mcp : undefined;
      const servers = mcp && isRecord(mcp.servers) ? mcp.servers : {};
      for (const key of ["cortex", "cortex-local"]) {
        if (key in servers && isCortexServer(key, servers[key])) {
          fragments.push(`mcp.servers.${key}`);
          const server = servers[key];
          if (isRecord(server) && typeof server.command === "string") commands.push(server.command);
        }
      }
      for (const key of ["plugins", "plugin"]) {
        const list = doc[key];
        if (!Array.isArray(list)) continue;
        if (
          list.some(
            (entry) =>
              typeof entry === "string" &&
              (/^@mocaos\/cortex-opencode(?:@|$)/u.test(entry) ||
                /(?:^|\/)adapters\/opencode\//u.test(entry)),
          )
        ) {
          fragments.push(key);
        }
      }
      return { fragments, commands };
    });
  }

  // OpenClaw
  {
    const path = join(ctx.homeDir, ".openclaw", "openclaw.json");
    inspectJsonConfig("openclaw", "config", path, (doc) => {
      const fragments: string[] = [];
      const commands: string[] = [];
      const mcp = isRecord(doc.mcp) ? doc.mcp : undefined;
      const servers = mcp && isRecord(mcp.servers) ? mcp.servers : {};
      for (const key of ["cortex", "cortex-local"]) {
        if (key in servers && isCortexServer(key, servers[key])) {
          fragments.push(`mcp.servers.${key}`);
          const server = servers[key];
          if (isRecord(server) && typeof server.command === "string") commands.push(server.command);
        }
      }
      const skills = isRecord(doc.skills) ? doc.skills : undefined;
      const entries = skills && isRecord(skills.entries) ? skills.entries : {};
      if ("cortex" in entries && isRecord(entries.cortex)) {
        fragments.push("skills.entries.cortex");
      }
      return { fragments, commands };
    });
  }

  // Pi
  for (const path of [
    join(ctx.cwd, ".pi", "settings.json"),
    join(ctx.homeDir, ".pi", "settings.json"),
  ]) {
    if (seen.has(path)) continue;
    seen.add(path);
    inspectJsonConfig("pi", "extension", path, (doc) => {
      const fragments: string[] = [];
      const commands: string[] = [];
      const extensions = Array.isArray(doc.extensions) ? doc.extensions : [];
      if (
        extensions.some(
          (entry) =>
            typeof entry === "string" &&
            (entry === CORTEX_PI_EXTENSION ||
              entry.startsWith(`${CORTEX_PI_EXTENSION}@`) ||
              /(?:^|\/)adapters\/pi\//u.test(entry)),
        )
      ) {
        fragments.push("extensions");
      }
      if (doc.cortexManaged === P96_MANAGED_MARKER) fragments.push("cortexManaged");
      return { fragments, commands };
    });
  }
  for (const path of [
    join(ctx.cwd, ".pi", "mcp.json"),
    join(ctx.homeDir, ".pi", "mcp.json"),
  ]) {
    if (seen.has(path)) continue;
    seen.add(path);
    inspectJsonConfig("pi", "config", path, (doc) => {
      const fragments: string[] = [];
      const commands: string[] = [];
      const servers = isRecord(doc.mcpServers) ? doc.mcpServers : {};
      for (const key of ["cortex", "cortex-local"]) {
        if (key in servers && isCortexServer(key, servers[key])) {
          fragments.push(`mcpServers.${key}`);
          const server = servers[key];
          if (isRecord(server) && typeof server.command === "string") commands.push(server.command);
        }
      }
      return { fragments, commands };
    });
  }
  inspectJsonConfig("pi", "continuity", join(ctx.homeDir, ".cortex", "pi-continuity.json"), (doc) => {
    const fragments: string[] = [];
    for (const key of ["enabled", "daemonUrl", "scopeId", "apiKey", "scopedKey", "taskKey", "recipient", "cursorPath"]) {
      if (key in doc) fragments.push(key);
    }
    return { fragments, commands: [] };
  });

  // Hermes sidecar + provider plugin directory
  inspectJsonConfig("hermes", "sidecar", join(ctx.hermesHome, "cortex.json"), (doc) => {
    const fragments: string[] = [];
    for (const key of ["continuity_enabled", "continuity_task_key", "continuity_recipient", "continuity_cursor_path", "require_grant", "requireGrant"]) {
      if (key in doc) fragments.push(key);
    }
    if (typeof doc.url === "string" && (doc.url.includes("127.0.0.1") || doc.url.includes("localhost")) && fragments.length > 0) {
      fragments.push("url");
    }
    return { fragments, commands: [] };
  });
  const hermesPluginDir = join(ctx.hermesHome, "plugins", "cortex");
  if (existsSync(hermesPluginDir)) {
    const missing = HERMES_PROVIDER_FILES.filter((name) => !existsSync(join(hermesPluginDir, name)));
    if (missing.length > 0) {
      findings.push({
        host: "hermes",
        kind: "plugin",
        path: hermesPluginDir,
        state: "partial",
        fragments: missing.map((name) => `plugins/cortex/${name}`),
        reason: `partial-install: missing provider file(s) ${missing.join(", ")}`,
        remediation: [
          "Re-run `cortex install hermes` to repair the provider copy, or run `cortex uninstall hermes` to remove it.",
        ],
        required: true,
      });
    }
  } else {
    const sidecarPath = join(ctx.hermesHome, "cortex.json");
    if (existsSync(sidecarPath)) {
      const sidecar = readJsonFile(sidecarPath);
      if (sidecar.parsed !== undefined && ("continuity_enabled" in sidecar.parsed || "url" in sidecar.parsed)) {
        findings.push(legacyFinding("hermes", "sidecar", sidecarPath, ["cortex.json"], "legacy-sidecar-without-plugin", false));
      }
    }
  }

  // Codex TOML
  {
    const path = join(ctx.homeDir, ".codex", "config.toml");
    if (existsSync(path)) {
      let text = "";
      try {
        text = readFileSync(path, "utf8");
      } catch (error) {
        corrupt("codex", "config", path, String(error));
      }
      if (text.length > 0) {
        try {
          validateTomlText(path, text);
          if (/^\s*\[mcp_servers\.cortex(?:-local)?\]/mu.test(text)) {
            findings.push(legacyFinding("codex", "config", path, ["mcp_servers.cortex"], "legacy-mcp-server", false));
          }
        } catch (error) {
          corrupt("codex", "config", path, error instanceof Error ? error.message : String(error));
        }
      }
    }
  }

  const unique = [...new Map(findings.map((finding) => [`${finding.path}:${finding.reason}`, finding])).values()];
  const legacy = unique.filter((finding) => finding.state === "legacy");
  const stale = unique.filter((finding) => finding.state === "stale");
  const partial = unique.filter((finding) => finding.state === "partial");
  const drifted = unique.filter((finding) => finding.state === "drifted");
  const corruptFindings = unique.filter((finding) => finding.state === "corrupt");
  const requiredFailures = [...stale, ...partial, ...corruptFindings];
  const remediation = [...new Set(unique.flatMap((finding) => finding.remediation))];
  return {
    ok: requiredFailures.length === 0,
    manifest: manifest.status,
    findings: unique,
    legacy,
    stale,
    partial,
    drifted,
    corrupt: corruptFindings,
    healthy: unique.filter((finding) => finding.state === "modern" || finding.state === "healthy"),
    remediation,
  };
}

function stripHooks(doc: Record<string, unknown>): boolean {
  const hooks = doc.hooks;
  if (!isRecord(hooks)) return false;
  let changed = false;
  for (const event of Object.keys(hooks)) {
    const value = hooks[event];
    if (!Array.isArray(value)) continue;
    const next: unknown[] = [];
    let eventChanged = false;
    for (const entry of value) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) {
        next.push(entry);
        continue;
      }
      const entryHooks = entry.hooks as unknown[];
      const matches = entryHooks.map((hook) => isCortexHookObject(hook));
      if (!matches.some(Boolean)) {
        next.push(entry);
        continue;
      }
      eventChanged = true;
      const hasMarker = entry.managedBy === P96_MANAGED_MARKER || entry.cortexManaged === true;
      if (hasMarker && matches.every(Boolean)) continue;
      if (event === "PreToolUse" && entryHooks.every(isCortexPreToolUseHook)) continue;
      const remaining = entryHooks.filter((_, index) => !matches[index]);
      if (remaining.length === 0) continue;
      next.push({ ...entry, hooks: remaining });
    }
    if (!eventChanged) continue;
    if (next.length === 0) delete hooks[event];
    else hooks[event] = next;
    changed = true;
  }
  if (changed && Object.keys(hooks).length === 0) delete doc.hooks;
  return changed;
}

function stripCortexServers(doc: Record<string, unknown>, key: "mcpServers" | "mcp"): boolean {
  const container = doc[key];
  if (!isRecord(container)) return false;
  const servers = key === "mcp" ? (isRecord(container.servers) ? container.servers : undefined) : container;
  if (!isRecord(servers)) return false;
  let changed = false;
  for (const name of ["cortex", "cortex-local"]) {
    if (name in servers && isCortexServer(name, servers[name])) {
      delete servers[name];
      changed = true;
    }
  }
  if (!changed) return false;
  if (Object.keys(servers).length === 0) {
    if (key === "mcp") delete container.servers;
    else delete doc[key];
  }
  if (key === "mcp" && Object.keys(container).length === 0) delete doc.mcp;
  return true;
}

function stripCortexStrings(value: unknown, remove: (entry: string) => boolean): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const kept = value.filter((entry) => typeof entry === "string" && !remove(entry)) as string[];
  return kept;
}

export interface LegacyUninstallOptions {
  preview?: boolean;
  /** Paths (resolved fragments) that remain transitionally untouched. */
  skipPaths?: ReadonlySet<string>;
}

export function planAndApplyLegacyUninstall(
  ctx: HostInstallContext,
  options: LegacyUninstallOptions = {},
): LegacyUninstallOutcome {
  const scan = scanHostInstalls(ctx);
  const preview = options.preview === true;
  const refused: Array<{ path: string; reason: string }> = [];
  const files: LegacyFileAction[] = [];
  const pendingWrites: Array<{ path: string; nextText: string | null; host: string }> = [];
  const removed: string[] = [];

  // Corrupt config files fail closed before any write.
  for (const finding of scan.corrupt) {
    if (finding.kind === "manifest") continue;
    if (options.skipPaths?.has(finding.path)) continue;
    refused.push({ path: finding.path, reason: finding.reason });
  }
  if (refused.length > 0) {
    return { ok: false, found: true, files: [], refused, writes: 0, removed: [] };
  }

  const manifests: Array<{ path: string; remove: boolean; host: string }> = [];
  if (scan.manifest.status === "corrupt") {
    manifests.push({ path: scan.manifest.path, remove: true, host: "project" });
  }
  if (scan.manifest.status === "stale") {
    refused.push({ path: scan.manifest.path, reason: "manifest-stale-schema" });
    return { ok: false, found: true, files: [], refused, writes: 0, removed: [] };
  }

  const addTransform = (
    host: string,
    path: string,
    transform: (doc: Record<string, unknown>) => boolean | "remove",
  ): void => {
    if (!existsSync(path) || options.skipPaths?.has(path)) return;
    const read = readJsonFile(path);
    if (read.parsed === undefined) return;
    const doc = JSON.parse(JSON.stringify(read.parsed)) as Record<string, unknown>;
    const result = transform(doc);
    if (result === false) return;
    if (result === "remove" || Object.keys(doc).length === 0) {
      pendingWrites.push({ path, nextText: null, host });
      files.push({ path, action: "remove", host, source: "legacy" });
      return;
    }
    const nextText = `${JSON.stringify(doc, null, 2)}\n`;
    if (nextText === read.text) return;
    pendingWrites.push({ path, nextText, host });
    files.push({ path, action: "update", host, source: "legacy" });
  };

  // Claude Code
  for (const path of new Set([
    join(ctx.homeDir, ".claude", "settings.json"),
    join(ctx.cwd, ".claude", "settings.json"),
  ])) {
    addTransform("claude-code", path, (doc) => {
      let changed = stripHooks(doc);
      if (doc.cortexManaged === P96_MANAGED_MARKER) {
        delete doc.cortexManaged;
        changed = true;
      }
      return changed;
    });
  }
  for (const path of new Set([join(ctx.cwd, ".mcp.json"), join(ctx.homeDir, ".mcp.json")])) {
    addTransform("claude-code", path, (doc) => stripCortexServers(doc, "mcpServers"));
  }

  // OpenCode
  for (const path of new Set([
    join(ctx.cwd, "opencode.json"),
    join(ctx.homeDir, ".config", "opencode", "opencode.json"),
  ])) {
    addTransform("opencode", path, (doc) => {
      let changed = stripCortexServers(doc, "mcp");
      for (const key of ["plugins", "plugin"] as const) {
        const list = doc[key];
        if (!Array.isArray(list)) continue;
        const kept = stripCortexStrings(
          list,
          (entry) =>
            entry.startsWith(CORTEX_OPENCODE_PLUGIN) ||
            /(?:^|\/)adapters\/opencode\//u.test(entry) ||
            entry.includes("cortex-opencode"),
        );
        if (kept !== undefined && kept.length !== list.length) {
          if (kept.length === 0) delete doc[key];
          else doc[key] = kept;
          changed = true;
        }
      }
      if (doc.cortexManaged === P96_MANAGED_MARKER) {
        delete doc.cortexManaged;
        changed = true;
      }
      return changed;
    });
  }

  // OpenClaw
  addTransform("openclaw", join(ctx.homeDir, ".openclaw", "openclaw.json"), (doc) => {
    let changed = stripCortexServers(doc, "mcp");
    const skills = isRecord(doc.skills) ? doc.skills : undefined;
    const entries = skills && isRecord(skills.entries) ? skills.entries : undefined;
    if (skills && entries && "cortex" in entries && isRecord(entries.cortex)) {
      delete entries.cortex;
      changed = true;
      if (Object.keys(entries).length === 0) delete skills.entries;
      if (Object.keys(skills).length === 0) delete doc.skills;
    }
    return changed;
  });

  // Pi
  for (const path of new Set([
    join(ctx.cwd, ".pi", "settings.json"),
    join(ctx.homeDir, ".pi", "settings.json"),
  ])) {
    addTransform("pi", path, (doc) => {
      let changed = false;
      const extensions = doc.extensions;
      if (Array.isArray(extensions)) {
        const kept = stripCortexStrings(
          extensions,
          (entry) =>
            entry === CORTEX_PI_EXTENSION ||
            entry.startsWith(`${CORTEX_PI_EXTENSION}@`) ||
            /(?:^|\/)adapters\/pi\//u.test(entry),
        );
        if (kept !== undefined && kept.length !== extensions.length) {
          if (kept.length === 0) delete doc.extensions;
          else doc.extensions = kept;
          changed = true;
        }
      }
      if (doc.cortexManaged === P96_MANAGED_MARKER) {
        delete doc.cortexManaged;
        changed = true;
      }
      return changed;
    });
  }
  for (const path of new Set([
    join(ctx.cwd, ".pi", "mcp.json"),
    join(ctx.homeDir, ".pi", "mcp.json"),
  ])) {
    addTransform("pi", path, (doc) => stripCortexServers(doc, "mcpServers"));
  }
  addTransform("pi", join(ctx.homeDir, ".cortex", "pi-continuity.json"), (doc) => {
    let changed = false;
    for (const key of ["enabled", "daemonUrl", "scopeId", "apiKey", "scopedKey", "taskKey", "recipient", "cursorPath"]) {
      if (key in doc) {
        delete doc[key];
        changed = true;
      }
    }
    return changed ? (Object.keys(doc).length === 0 ? "remove" : true) : false;
  });

  // Hermes sidecar + provider files
  addTransform("hermes", join(ctx.hermesHome, "cortex.json"), (doc) => {
    const hasCortex =
      "continuity_enabled" in doc ||
      "continuity_task_key" in doc ||
      "continuity_recipient" in doc ||
      "continuity_cursor_path" in doc ||
      "require_grant" in doc ||
      "requireGrant" in doc ||
      (typeof doc.url === "string" &&
        (doc.url.includes("127.0.0.1") || doc.url.includes("localhost")));
    if (!hasCortex) return false;
    let changed = false;
    for (const key of [
      "url",
      "scope",
      "require_grant",
      "requireGrant",
      "continuity_enabled",
      "continuity_task_key",
      "continuity_recipient",
      "continuity_cursor_path",
      "continuity_handoff_recipient",
    ]) {
      if (key in doc) {
        delete doc[key];
        changed = true;
      }
    }
    return changed;
  });
  const pluginDir = join(ctx.hermesHome, "plugins", "cortex");
  if (existsSync(pluginDir)) {
    const statusPath = join(pluginDir, "status.json");
    let statusCortex = true;
    if (existsSync(statusPath)) {
      const status = readJsonFile(statusPath);
      statusCortex = status.parsed === undefined || status.parsed.provider === "cortex";
    }
    if (statusCortex) {
      for (const name of ["status.json", ...HERMES_PROVIDER_FILES]) {
        const path = join(pluginDir, name);
        if (!existsSync(path)) continue;
        pendingWrites.push({ path, nextText: null, host: "hermes" });
        files.push({ path, action: "remove", host: "hermes", source: "legacy" });
      }
    }
  }

  // Codex TOML
  {
    const path = join(ctx.homeDir, ".codex", "config.toml");
    if (existsSync(path) && !options.skipPaths?.has(path)) {
      const read = readFileSync(path, "utf8");
      if (read.trim().length > 0) {
        const blocks: TomlCortexBlock[] = [
          { header: "mcp_servers.cortex", lines: [] },
          { header: "mcp_servers.cortex-local", lines: [] },
        ];
        try {
          const { text } = prepareTomlCortexText(path, read, blocks, "uninstall");
          if (text !== read) {
            pendingWrites.push({ path, nextText: text, host: "codex" });
            files.push({ path, action: "update", host: "codex", source: "legacy" });
          }
        } catch (error) {
          refused.push({ path, reason: `corrupt-toml: ${error instanceof Error ? error.message : String(error)}` });
          return { ok: false, found: true, files: [], refused, writes: 0, removed: [] };
        }
      }
    }
  }

  const manifestWrites = manifests.filter((m) => m.remove && existsSync(m.path)).length;
  if (!preview) {
    for (const manifest of manifests) {
      if (manifest.remove && existsSync(manifest.path)) {
        atomicRemoveFile(manifest.path);
        removed.push(manifest.path);
        files.push({ path: manifest.path, action: "remove", host: manifest.host, source: "legacy" });
      }
    }
    for (const write of pendingWrites) {
      if (write.nextText === null) {
        atomicRemoveFile(write.path);
        removed.push(write.path);
      } else {
        atomicWriteFile(write.path, write.nextText);
      }
    }
  }
  const writes = preview ? 0 : manifestWrites + pendingWrites.length;
  const found = files.length > 0 || manifestWrites > 0 || scan.manifest.status === "corrupt" || scan.legacy.length > 0;
  return {
    ok: true,
    found,
    files,
    refused: [],
    writes: preview ? 0 : writes,
    removed: preview ? [] : removed,
  };
}

export function fileSha256(path: string): string | null {
  try {
    return sha256(readFileSync(path));
  } catch {
    return null;
  }
}
