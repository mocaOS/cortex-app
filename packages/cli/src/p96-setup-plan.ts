/** Pure project setup planner: tool-only defaults, opt-in hooks/seed, exact undo. */
import { join } from "node:path";

export const P96_SETUP_PLAN_SCHEMA = "cortex/p96-setup-plan@1" as const;
export const P96_MANAGED_MARKER = "cortex/p96-setup@1" as const;
export type P96SetupHost = "claude-code" | "opencode" | "pi" | "hermes";
export type P96SetupAction = "create" | "merge" | "unchanged";
export interface P96SetupPreviewDiff { path: string; action: P96SetupAction; managedMarker: string; content: string; }
export interface P96SetupUndoEntry { path: string; removeKeys: string[]; }
export interface P96SetupPlan { schema: typeof P96_SETUP_PLAN_SCHEMA; previewDiffs: P96SetupPreviewDiff[]; undoEntries: P96SetupUndoEntry[]; hooksEnabled: boolean; repoSeedEnabled: boolean; }
export interface P96SetupPlanInput { rootDir: string; hosts: readonly P96SetupHost[]; enableLifecycleHooks?: boolean; enableRepoSeed?: boolean; existingFiles?: Readonly<Record<string, string>>; }

const HOST_ORDER: readonly P96SetupHost[] = ["claude-code", "opencode", "pi", "hermes"];
const BASE_URL = "http://127.0.0.1:8787";
const MCP_URL = `${BASE_URL}/mcp`;
const KEY_TEMPLATE = "${CORTEX_API_KEY}";
const PI_EXTENSION = "@mocaos/cortex-pi";
const OPENCODE_PLUGIN = "@mocaos/cortex-opencode";
const MANAGED_KEY = "cortexManaged";
const HOOK_SESSION_START_COMMAND =
  "cortex recall --json --query 'project standing brief' --scope private --k 5 --max-tokens 1200";
const HOOK_STOP_COMMAND =
  "cortex record --source-class session_checkpoint --scope private --json";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function isCortexHookGroup(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.hooks) || value.hooks.length === 0) return false;
  if (value.managedBy === P96_MANAGED_MARKER || value.cortexManaged === true) return true;
  // Legacy marker-less plans are recognized only by their exact built-in
  // commands, never by a broad `cortex recall`/`cortex record` substring that
  // could capture a user's custom hook query or scope.
  return value.hooks.every(
    (hook) =>
      isRecord(hook) &&
      typeof hook.command === "string" &&
      (hook.command === HOOK_SESSION_START_COMMAND || hook.command === HOOK_STOP_COMMAND),
  );
}
function isManagedPackage(value: unknown): value is string {
  return typeof value === "string" && /^@mocaos\/cortex-(?:pi|opencode)(?:@|$)/u.test(value);
}
function parseObject(content: string | undefined): Record<string, unknown> {
  if (content === undefined || content.trim().length === 0) return {};
  try { const parsed: unknown = JSON.parse(content); return isRecord(parsed) ? parsed : {}; } catch { return {}; }
}
function mergeObject(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    out[key] = isRecord(value) ? mergeObject(isRecord(out[key]) ? out[key] : {}, value) : value;
  }
  return out;
}
function mergeHooks(existing: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = isRecord(existing) ? { ...existing } : {};
  const groups: Record<string, unknown> = {
    SessionStart: {
      managedBy: P96_MANAGED_MARKER,
      matcher: "startup|resume|clear|compact",
      hooks: [{ type: "command", command: HOOK_SESSION_START_COMMAND, timeout: 20 }],
    },
    Stop: {
      managedBy: P96_MANAGED_MARKER,
      hooks: [{ type: "command", command: HOOK_STOP_COMMAND, timeout: 30 }],
    },
  };
  for (const [event, group] of Object.entries(groups)) {
    const current = Array.isArray(out[event]) ? (out[event] as unknown[]) : [];
    out[event] = [...current.filter((entry) => !isCortexHookGroup(entry)), group];
  }
  return out;
}
function unionManaged(existing: unknown, addition: string): unknown[] {
  const list = Array.isArray(existing) ? existing.filter((entry) => !isManagedPackage(entry) || entry === addition) : [];
  return list.includes(addition) ? list : [...list, addition];
}
function lookupExisting(files: Readonly<Record<string, string>> | undefined, absolute: string, relative: string): string | undefined {
  if (files === undefined) return undefined;
  for (const key of [absolute, relative, `./${relative}`]) {
    const value = files[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function buildProjectSetupPlan(input: P96SetupPlanInput): P96SetupPlan {
  const hooks = input.enableLifecycleHooks === true;
  const seed = input.enableRepoSeed === true;
  const hostSet = new Set(input.hosts);
  const pending: Array<{ relative: string; removeKeys: string[]; next: Record<string, unknown> }> = [];
  const existingFor = (relative: string): Record<string, unknown> =>
    parseObject(lookupExisting(input.existingFiles, join(input.rootDir, relative), relative));
  const add = (relative: string, removeKeys: string[], next: Record<string, unknown>): void => {
    pending.push({ relative, removeKeys, next });
  };
  const hookPatch = (existing: Record<string, unknown>): Record<string, unknown> => ({
    hooks: mergeHooks(existing.hooks), [MANAGED_KEY]: P96_MANAGED_MARKER,
  });

  for (const host of HOST_ORDER) {
    if (!hostSet.has(host)) continue;
    if (host === "claude-code") {
      add(".mcp.json", ["mcpServers.cortex", MANAGED_KEY], mergeObject(existingFor(".mcp.json"), {
        mcpServers: { cortex: { type: "http", url: MCP_URL, headers: { "X-API-Key": KEY_TEMPLATE }, timeout: 600_000 } },
        [MANAGED_KEY]: P96_MANAGED_MARKER,
      }));
      if (hooks) add(".claude/settings.json", ["hooks", MANAGED_KEY], mergeObject(existingFor(".claude/settings.json"), hookPatch(existingFor(".claude/settings.json"))));
    } else if (host === "opencode") {
      const existing = existingFor("opencode.json");
      const patch: Record<string, unknown> = {
        mcp: { servers: { cortex: { type: "remote", url: MCP_URL, oauth: false, headers: { "X-API-Key": "{env:CORTEX_API_KEY}" }, codemode: false, timeout: 60_000 } } },
        [MANAGED_KEY]: P96_MANAGED_MARKER,
      };
      const removeKeys = ["mcp.servers.cortex", MANAGED_KEY];
      if (hooks) { patch.plugins = unionManaged(existing.plugins, OPENCODE_PLUGIN); removeKeys.push("plugins"); }
      add("opencode.json", removeKeys, mergeObject(existing, patch));
    } else if (host === "pi") {
      add(".pi/mcp.json", ["mcpServers.cortex", MANAGED_KEY], mergeObject(existingFor(".pi/mcp.json"), {
        mcpServers: { cortex: { url: MCP_URL, headers: { "X-API-Key": KEY_TEMPLATE }, exposure: "direct", timeout: 60 } },
        [MANAGED_KEY]: P96_MANAGED_MARKER,
      }));
      if (hooks) {
        const settings = existingFor(".pi/settings.json");
        add(".pi/settings.json", ["extensions", MANAGED_KEY], mergeObject(settings, {
          extensions: unionManaged(settings.extensions, PI_EXTENSION), [MANAGED_KEY]: P96_MANAGED_MARKER,
        }));
      }
    } else {
      const sidecar = existingFor(".hermes/cortex.json");
      const patch: Record<string, unknown> = { url: BASE_URL, [MANAGED_KEY]: P96_MANAGED_MARKER };
      const removeKeys = ["url", MANAGED_KEY];
      if (hooks) { patch.hooks = mergeHooks(sidecar.hooks); removeKeys.push("hooks"); }
      add(".hermes/cortex.json", removeKeys, mergeObject(sidecar, patch));
    }
  }
  if (seed) {
    add(".cortex/repo-seed.json", ["repoSeed", MANAGED_KEY], mergeObject(existingFor(".cortex/repo-seed.json"), {
      repoSeed: { mode: "opt-in", hosts: HOST_ORDER.filter((host) => hostSet.has(host)) },
      [MANAGED_KEY]: P96_MANAGED_MARKER,
    }));
  }
  pending.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  const previewDiffs: P96SetupPreviewDiff[] = [];
  const undoEntries: P96SetupUndoEntry[] = [];
  for (const file of pending) {
    const path = join(input.rootDir, file.relative);
    const content = `${JSON.stringify(file.next, null, 2)}\n`;
    const existing = lookupExisting(input.existingFiles, path, file.relative);
    const action: P96SetupAction = existing === undefined ? "create" : existing === content ? "unchanged" : "merge";
    previewDiffs.push({ path, action, managedMarker: P96_MANAGED_MARKER, content });
    undoEntries.push({ path, removeKeys: file.removeKeys });
  }
  return { schema: P96_SETUP_PLAN_SCHEMA, previewDiffs, undoEntries, hooksEnabled: hooks, repoSeedEnabled: seed };
}

function removeManagedStrings(target: Record<string, unknown>, key: string): boolean {
  const current = target[key];
  if (!Array.isArray(current)) return false;
  const next = current.filter((entry) => !isManagedPackage(entry));
  if (next.length === current.length) return false;
  if (next.length === 0) delete target[key]; else target[key] = next;
  return true;
}
function removeHooks(target: Record<string, unknown>, key: string): boolean {
  const hooks = target.hooks;
  if (!isRecord(hooks)) return false;
  const event = key.includes(".") ? key.slice(key.indexOf(".") + 1) : undefined;
  let changed = false;
  for (const name of Object.keys(hooks)) {
    if (event !== undefined && name !== event) continue;
    const value = hooks[name];
    if (!Array.isArray(value)) continue;
    const next = value.filter((entry) => !isCortexHookGroup(entry));
    if (next.length === value.length) continue;
    if (next.length === 0) delete hooks[name]; else hooks[name] = next;
    changed = true;
  }
  if (changed && Object.keys(hooks).length === 0) delete target.hooks;
  return changed;
}
function deletePath(target: Record<string, unknown>, parts: readonly string[]): boolean {
  const head = parts[0];
  if (head === undefined) return false;
  if (parts.length === 1) {
    if (!Object.prototype.hasOwnProperty.call(target, head)) return false;
    delete target[head];
    return true;
  }
  const child = target[head];
  if (!isRecord(child)) return false;
  const removed = deletePath(child, parts.slice(1));
  if (removed && Object.keys(child).length === 0) delete target[head];
  return removed;
}

export function applyManagedUndo(currentContent: string, removeKeys: readonly string[]): string {
  if (currentContent.trim().length === 0) return currentContent;
  let parsed: unknown;
  try { parsed = JSON.parse(currentContent); } catch { return currentContent; }
  if (!isRecord(parsed)) return currentContent;
  let changed = false;
  for (const raw of removeKeys) {
    const key = raw.trim().replace(/^\./u, "");
    if (key === "hooks" || key.startsWith("hooks.")) changed = removeHooks(parsed, key) || changed;
    else if (key === "extensions" || key === "plugins") changed = removeManagedStrings(parsed, key) || changed;
    else changed = deletePath(parsed, key.split(".").filter(Boolean)) || changed;
  }
  return changed ? `${JSON.stringify(parsed, null, 2)}\n` : currentContent;
}
