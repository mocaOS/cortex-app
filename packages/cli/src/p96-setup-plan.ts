/** Pure project setup planner: tool-only defaults, opt-in hooks/seed, exact undo. */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const P96_SETUP_PLAN_SCHEMA = "cortex/p96-setup-plan@1" as const;
export const P96_MANAGED_MARKER = "cortex/p96-setup@1" as const;
export const P96_SETUP_OWNERSHIP_SCHEMA = "cortex/p96-setup-ownership@1" as const;
export const P96_SETUP_MANIFEST_PATH = ".cortex/setup-manifest.json" as const;
export type P96SetupHost = "claude-code" | "opencode" | "pi" | "hermes";
export type P96SetupAction = "create" | "merge" | "unchanged" | "conflict";

export interface P96SetupFragmentDiff {
  path: string;
  pointer: string;
  action: "add" | "update" | "remove";
  owned: boolean;
  before?: unknown;
  after?: unknown;
}
export interface P96SetupCapabilities {
  tools: boolean;
  lifecycleHooks: boolean;
  repoSeed: boolean;
  capture: boolean;
  egress: boolean;
}
export interface P96SetupConflict {
  path: string;
  reason: "invalid-json" | "ambiguous-ownership";
}
export interface P96HostAssetStatus {
  host: P96SetupHost | "system";
  id: string;
  kind: string;
  status: "available" | "unavailable";
  path?: string;
  reason?: string;
}
export interface P96SetupPreviewDiff {
  path: string;
  action: P96SetupAction;
  managedMarker: string;
  content: string;
  fragments: P96SetupFragmentDiff[];
  baseDigest: string | null;
}
export interface P96SetupUndoEntry { path: string; removeKeys: string[]; }
export interface P96SetupPlan {
  schema: typeof P96_SETUP_PLAN_SCHEMA;
  previewDiffs: P96SetupPreviewDiff[];
  undoEntries: P96SetupUndoEntry[];
  hooksEnabled: boolean;
  repoSeedEnabled: boolean;
  capabilities: P96SetupCapabilities;
  conflicts: P96SetupConflict[];
  planDigest: string;
  status: "available" | "unavailable";
  reason?: string;
  assets: P96HostAssetStatus[];
}
export interface P96SetupPlanInput {
  rootDir: string;
  hosts: readonly P96SetupHost[];
  enableLifecycleHooks?: boolean;
  enableRepoSeed?: boolean;
  existingFiles?: Readonly<Record<string, string>>;
  packageRoot?: string;
}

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
function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}
function isCortexHookObject(hook: unknown): boolean {
  if (!isRecord(hook) || hook.type !== "command" || typeof hook.command !== "string") return false;
  const command = hook.command;
  if (command.includes("preaction check --envelope")) return true;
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
  return command === HOOK_SESSION_START_COMMAND || command === HOOK_STOP_COMMAND;
}
function isCortexHookGroup(value: unknown): boolean {
  if (!isRecord(value) || !Array.isArray(value.hooks) || value.hooks.length === 0) return false;
  return value.hooks.every(isCortexHookObject);
}
function isManagedPackage(value: unknown): value is string {
  return (
    typeof value === "string" &&
    (/^@mocaos\/cortex-(?:pi|opencode)(?:@|$)/u.test(value) ||
      /(?:^|\/)adapters\/(?:opencode|pi)\//u.test(value) ||
      /(?:^|\/)skills(?:\/|$)/u.test(value))
  );
}
function parseObjectStrict(content: string | undefined): { ok: true; value: Record<string, unknown> } | { ok: false } {
  if (content === undefined || content.trim().length === 0) return { ok: true, value: {} };
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? { ok: true, value: parsed } : { ok: false };
  } catch {
    return { ok: false };
  }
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
    const next: unknown[] = [];
    for (const entry of current) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) {
        next.push(entry);
        continue;
      }
      const hooks = entry.hooks as unknown[];
      const matches = hooks.map(isCortexHookObject);
      if (!matches.some(Boolean)) {
        next.push(entry);
        continue;
      }
      const hasMarker =
        entry.managedBy === P96_MANAGED_MARKER || entry.cortexManaged === true;
      if (hasMarker && matches.every(Boolean)) continue;
      const remaining = hooks.filter((_, index) => !matches[index]);
      if (remaining.length === 0) continue;
      next.push({ ...entry, hooks: remaining });
    }
    out[event] = [...next, group];
  }
  return out;
}
function unionManaged(existing: unknown, addition: string): unknown[] {
  const list = Array.isArray(existing) ? existing.filter((entry) => !isManagedPackage(entry) || entry === addition) : [];
  return list.includes(addition) ? list : [...list, addition];
}
function lookupExisting(files: Readonly<Record<string, string>> | undefined, absolute: string, relativePath: string): string | undefined {
  if (files === undefined) return undefined;
  for (const key of [absolute, relativePath, `./${relativePath}`]) {
    const value = files[key];
    if (typeof value === "string") return value;
  }
  return undefined;
}

function isAmbiguousExisting(relativePath: string, parsed: Record<string, unknown>): boolean {
  if (parsed[MANAGED_KEY] === P96_MANAGED_MARKER) return false;
  if (relativePath === ".mcp.json" || relativePath === ".pi/mcp.json") {
    const servers = parsed["mcpServers"];
    return isRecord(servers) && ("cortex" in servers || "cortex-local" in servers);
  }
  if (relativePath === "opencode.json") {
    const mcp = parsed["mcp"];
    if (isRecord(mcp) && isRecord(mcp["servers"]) && "cortex" in (mcp["servers"] as Record<string, unknown>)) return true;
    return Array.isArray(parsed["plugins"]) && parsed["plugins"].some((entry) => isManagedPackage(entry));
  }
  if (relativePath === ".hermes/cortex.json") {
    return "url" in parsed || "hooks" in parsed;
  }
  if (relativePath === ".pi/settings.json") {
    return Array.isArray(parsed["extensions"]) && parsed["extensions"].some((entry) => isManagedPackage(entry));
  }
  if (relativePath === ".cortex/repo-seed.json") {
    return "repoSeed" in parsed;
  }
  return false;
}

function diffFragments(
  before: Record<string, unknown>,
  after: Record<string, unknown>,
  ownedPaths: ReadonlySet<string>,
): P96SetupFragmentDiff[] {
  const out: P96SetupFragmentDiff[] = [];
  const visit = (left: unknown, right: unknown, path: string): void => {
    if (isRecord(left) && isRecord(right)) {
      const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
      for (const key of keys) {
        const childPath = path.length === 0 ? key : `${path}.${key}`;
        const pointer = `/${childPath.replace(/\./gu, "/")}`;
        const hasLeft = Object.prototype.hasOwnProperty.call(left, key);
        const hasRight = Object.prototype.hasOwnProperty.call(right, key);
        if (hasLeft && !hasRight) {
          out.push({ path: childPath, pointer, action: "remove", owned: ownedPaths.has(childPath) || ownedPaths.has(pointer), before: left[key] });
        } else if (!hasLeft && hasRight) {
          out.push({ path: childPath, pointer, action: "add", owned: ownedPaths.has(childPath) || ownedPaths.has(pointer), after: right[key] });
        } else {
          visit(left[key], right[key], childPath);
        }
      }
      return;
    }
    if (JSON.stringify(left) !== JSON.stringify(right)) {
      const pointer = `/${path.replace(/\./gu, "/")}`;
      out.push({ path, pointer, action: "update", owned: ownedPaths.has(path) || ownedPaths.has(pointer), before: left, after: right });
    }
  };
  visit(before, after, "");
  return out;
}

function resolvePackageRoot(input: P96SetupPlanInput): string {
  if (input.packageRoot?.trim()) return resolve(input.packageRoot);
  let current = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = join(current, "package.json");
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, "utf8")) as { name?: unknown };
        if (parsed.name === "@mocaos/cortex") return current;
      } catch {
        /* keep walking */
      }
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return current;
    current = parent;
  }
}

function fileReadable(path: string): boolean {
  try {
    if (!existsSync(path)) return false;
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

function resolvePlanAssets(hosts: readonly P96SetupHost[], packageRoot: string): P96HostAssetStatus[] {
  const assets: P96HostAssetStatus[] = [];
  const req = (() => {
    try {
      return createRequire(join(packageRoot, "package.json"));
    } catch {
      return undefined;
    }
  })();
  for (const host of hosts) {
    if (host === "opencode") {
      const bundled = join(packageRoot, "adapters", "opencode", "dist", "index.js");
      let resolved = fileReadable(bundled) ? bundled : undefined;
      if (resolved === undefined && req) {
        try {
          const entry = req.resolve(OPENCODE_PLUGIN);
          if (fileReadable(entry)) resolved = realpathSync(entry);
        } catch {
          /* unavailable */
        }
      }
      assets.push(
        resolved !== undefined
          ? { host, id: "opencode-plugin", kind: "plugin", status: "available", path: resolved }
          : { host, id: "opencode-plugin", kind: "plugin", status: "unavailable", path: bundled, reason: `host asset unavailable: opencode plugin missing at ${bundled}` },
      );
    } else if (host === "pi") {
      const bundled = join(packageRoot, "adapters", "pi", "dist", "index.js");
      let resolved = fileReadable(bundled) ? bundled : undefined;
      if (resolved === undefined && req) {
        try {
          const entry = req.resolve(PI_EXTENSION);
          if (fileReadable(entry)) resolved = realpathSync(entry);
        } catch {
          /* unavailable */
        }
      }
      assets.push(
        resolved !== undefined
          ? { host, id: "pi-extension", kind: "extension", status: "available", path: resolved }
          : { host, id: "pi-extension", kind: "extension", status: "unavailable", path: bundled, reason: `host asset unavailable: pi extension missing at ${bundled}` },
      );
    } else if (host === "hermes") {
      const candidates = [join(packageRoot, "adapters", "hermes")];
      // Only recognize the monorepo sibling adapter path in the exact
      // source-checkout layout `<workspace>/packages/cli/src`, keeping the
      // lookup contained to the package root / workspace packages directory.
      const moduleDir = dirname(fileURLToPath(import.meta.url));
      const cliDir = resolve(moduleDir, "..");
      const packagesDir = resolve(moduleDir, "..", "..");
      if (basename(cliDir) === "cli" && basename(packagesDir) === "packages") {
        const workspaceCandidate = resolve(packagesDir, "adapters", "hermes");
        const rel = relative(packagesDir, workspaceCandidate);
        if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) {
          candidates.push(workspaceCandidate);
        }
      }
      const adapterDir = candidates.find((candidate) =>
        existsSync(join(candidate, "__init__.py")),
      );
      if (adapterDir !== undefined) {
        assets.push({ host, id: "hermes-provider", kind: "provider", status: "available", path: adapterDir });
      } else {
        const candidate = join(packageRoot, "adapters", "hermes", "__init__.py");
        assets.push({ host, id: "hermes-provider", kind: "provider", status: "unavailable", path: candidate, reason: `host asset unavailable: Hermes provider missing at ${candidate}` });
      }
    } else if (host === "claude-code") {
      const candidates = [join(packageRoot, "src", "bin.ts"), join(packageRoot, "dist", "cortex.js"), join(packageRoot, "dist", "bin.js")];
      const found = candidates.find((candidate) => fileReadable(candidate)) ?? candidates[0]!;
      assets.push({ host, id: "cli-executable", kind: "runtime", status: fileReadable(found) ? "available" : "unavailable", path: found, ...(fileReadable(found) ? {} : { reason: `host asset unavailable: CLI entrypoint missing at ${found}` }) });
    }
  }
  return assets;
}

export function buildProjectSetupPlan(input: P96SetupPlanInput): P96SetupPlan {
  const hooks = input.enableLifecycleHooks === true;
  const seed = input.enableRepoSeed === true;
  const hostSet = new Set(input.hosts);
  const pending: Array<{ relative: string; removeKeys: string[]; next: Record<string, unknown> }> = [];
  const conflicts: P96SetupConflict[] = [];
  const parsedExisting = new Map<string, Record<string, unknown>>();
  const existingFor = (relativePath: string): Record<string, unknown> => {
    const cached = parsedExisting.get(relativePath);
    if (cached !== undefined) return cached;
    const raw = lookupExisting(input.existingFiles, join(input.rootDir, relativePath), relativePath);
    const parsed = parseObjectStrict(raw);
    if (!parsed.ok) {
      conflicts.push({ path: join(input.rootDir, relativePath), reason: "invalid-json" });
      parsedExisting.set(relativePath, {});
      return {};
    }
    if (raw !== undefined && isAmbiguousExisting(relativePath, parsed.value)) {
      conflicts.push({ path: join(input.rootDir, relativePath), reason: "ambiguous-ownership" });
    }
    parsedExisting.set(relativePath, parsed.value);
    return parsed.value;
  };
  const add = (relativePath: string, removeKeys: string[], next: Record<string, unknown>): void => {
    pending.push({ relative: relativePath, removeKeys, next });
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
      if (hooks) {
        const settings = existingFor(".claude/settings.json");
        add(".claude/settings.json", ["hooks", MANAGED_KEY], mergeObject(settings, hookPatch(settings)));
      }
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
    const conflict = conflicts.some((entry) => entry.path === path);
    const action: P96SetupAction = conflict
      ? "conflict"
      : existing === undefined
        ? "create"
        : existing === content
          ? "unchanged"
          : "merge";
    const ownedPaths = new Set<string>();
    for (const key of file.removeKeys) {
      ownedPaths.add(key);
      ownedPaths.add(`/${key.replace(/\./gu, "/")}`);
      ownedPaths.add(`${key}.${MANAGED_KEY}`);
    }
    ownedPaths.add(MANAGED_KEY);
    let beforeParsed: Record<string, unknown> = {};
    if (existing !== undefined) {
      const parsed = parseObjectStrict(existing);
      if (parsed.ok) beforeParsed = parsed.value;
    }
    const fragments = conflict ? [] : diffFragments(beforeParsed, file.next, ownedPaths);
    previewDiffs.push({
      path,
      action,
      managedMarker: P96_MANAGED_MARKER,
      content,
      fragments,
      baseDigest: existing === undefined ? null : sha256Hex(existing),
    });
    undoEntries.push({ path, removeKeys: file.removeKeys });
  }
  const packageRoot = resolvePackageRoot(input);
  const assets = resolvePlanAssets(HOST_ORDER.filter((host) => hostSet.has(host)), packageRoot);
  const unavailable = assets.filter((asset) => asset.status === "unavailable");
  const capabilities: P96SetupCapabilities = {
    tools: hostSet.size > 0,
    lifecycleHooks: hooks,
    repoSeed: seed,
    capture: hooks,
    egress: false,
  };
  const digestBody = {
    schema: P96_SETUP_PLAN_SCHEMA,
    hosts: HOST_ORDER.filter((host) => hostSet.has(host)),
    hooksEnabled: hooks,
    repoSeedEnabled: seed,
    previewDiffs: previewDiffs.map((diff) => ({
      path: diff.path,
      action: diff.action,
      baseDigest: diff.baseDigest,
      plannedSha256: sha256Hex(diff.content),
      fragments: diff.fragments,
    })),
    conflicts,
    assets: assets.map((asset) => ({ host: asset.host, id: asset.id, status: asset.status, path: asset.path ?? null, reason: asset.reason ?? null })),
  };
  return {
    schema: P96_SETUP_PLAN_SCHEMA,
    previewDiffs,
    undoEntries,
    hooksEnabled: hooks,
    repoSeedEnabled: seed,
    capabilities,
    conflicts,
    planDigest: sha256Hex(JSON.stringify(digestBody)),
    status: conflicts.length > 0 || unavailable.length > 0 ? "unavailable" : "available",
    ...(conflicts.length > 0
      ? { reason: `conflicting ownership/JSON at ${conflicts.map((c) => c.path).join(", ")}` }
      : unavailable.length > 0
        ? { reason: unavailable.map((asset) => asset.reason ?? asset.id).join("; ") }
        : {}),
    assets,
  };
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
    const next: unknown[] = [];
    let eventChanged = false;
    for (const entry of value) {
      if (!isRecord(entry) || !Array.isArray(entry.hooks)) {
        next.push(entry);
        continue;
      }
      const entryHooks = entry.hooks as unknown[];
      const matches = entryHooks.map(isCortexHookObject);
      if (!matches.some(Boolean)) {
        next.push(entry);
        continue;
      }
      eventChanged = true;
      const hasMarker =
        entry.managedBy === P96_MANAGED_MARKER || entry.cortexManaged === true;
      if (hasMarker && matches.every(Boolean)) continue;
      const remaining = entryHooks.filter((_, index) => !matches[index]);
      if (remaining.length === 0) continue;
      next.push({ ...entry, hooks: remaining });
    }
    if (!eventChanged) continue;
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

// ---------------------------------------------------------------------------
// ownership manifest (exact before/after bytes + inverse patch)
// ---------------------------------------------------------------------------

export interface P96OwnedFragment {
  key: string;
  pointer: string;
  kind: "json-key" | "array-item" | "hook-group";
  bytes: string;
  bytesSha256: string;
  beforeBytes?: string | null;
  beforeBytesSha256?: string | null;
}
export interface P96OwnershipEntry {
  path: string;
  existedBefore: boolean;
  beforeSha256: string | null;
  afterSha256: string;
  beforeBytesBase64: string | null;
  afterBytesBase64: string;
  ownedFragments: P96OwnedFragment[];
  inversePatch: {
    restoreFile: { beforeSha256: string | null; beforeBytesBase64: string | null };
    operations: Array<{
      op: "remove-key" | "remove-array-item" | "remove-hook-group";
      pointer: string;
      expectedSha256: string;
      key: string;
    }>;
  };
}
export interface P96OwnershipManifest {
  schema: typeof P96_SETUP_OWNERSHIP_SCHEMA;
  files: P96OwnershipEntry[];
  createdDirs: string[];
}

function getAtPointer(value: unknown, pointer: string): unknown {
  const parts = pointer.split("/").filter(Boolean);
  let current: unknown = value;
  for (const part of parts) {
    if (!isRecord(current)) return undefined;
    current = current[part];
  }
  return current;
}

export function buildProjectSetupOwnership(
  plan: P96SetupPlan,
  rootDir: string,
  existingFiles?: Readonly<Record<string, string>>,
): P96OwnershipManifest {
  const files: P96OwnershipEntry[] = [];
  for (const diff of plan.previewDiffs) {
    if (diff.action === "conflict") continue;
    const rel = relative(rootDir, diff.path).split("\\").join("/");
    const before = lookupExisting(existingFiles, diff.path, rel);
    const undo = plan.undoEntries.find((entry) => entry.path === diff.path);
    const ownedFragments: P96OwnedFragment[] = [];
    let beforeParsed: unknown = undefined;
    if (before !== undefined) {
      const parsed = parseObjectStrict(before);
      if (parsed.ok) beforeParsed = parsed.value;
    }
    let afterParsed: unknown = undefined;
    try { afterParsed = JSON.parse(diff.content); } catch { afterParsed = undefined; }
    const operations: P96OwnershipEntry["inversePatch"]["operations"] = [];
    for (const key of undo?.removeKeys ?? []) {
      const pointer = `/${key.replace(/\./gu, "/")}`;
      const afterValue = getAtPointer(afterParsed, pointer);
      const beforeValue = beforeParsed !== undefined ? getAtPointer(beforeParsed, pointer) : undefined;
      const bytes = afterValue === undefined ? "" : JSON.stringify(afterValue);
      const beforeBytes = beforeValue === undefined ? null : JSON.stringify(beforeValue);
      ownedFragments.push({
        key,
        pointer,
        kind: key === "hooks" || key.startsWith("hooks.") ? "hook-group" : "json-key",
        bytes,
        bytesSha256: sha256Hex(bytes),
        beforeBytes,
        beforeBytesSha256: beforeBytes === null ? null : sha256Hex(beforeBytes),
      });
      operations.push({ op: "remove-key", pointer, expectedSha256: sha256Hex(bytes), key });
    }
    if (plan.hooksEnabled && isRecord(afterParsed) && isRecord(afterParsed["hooks"])) {
      for (const [event, groups] of Object.entries(afterParsed["hooks"])) {
        if (!Array.isArray(groups)) continue;
        groups.forEach((group, index) => {
          if (!isRecord(group) || group["managedBy"] !== P96_MANAGED_MARKER) return;
          const bytes = JSON.stringify(group);
          const pointer = `/hooks/${event}/${index}`;
          ownedFragments.push({
            key: `hooks.${event}`,
            pointer,
            kind: "hook-group",
            bytes,
            bytesSha256: sha256Hex(bytes),
          });
          operations.push({ op: "remove-hook-group", pointer, expectedSha256: sha256Hex(bytes), key: `hooks.${event}` });
        });
      }
    }
    const beforeBytes = before === undefined ? null : Buffer.from(before, "utf8").toString("base64");
    const afterBytes = Buffer.from(diff.content, "utf8").toString("base64");
    files.push({
      path: rel,
      existedBefore: before !== undefined,
      beforeSha256: before === undefined ? null : sha256Hex(before),
      afterSha256: sha256Hex(diff.content),
      beforeBytesBase64: beforeBytes,
      afterBytesBase64: afterBytes,
      ownedFragments,
      inversePatch: {
        restoreFile: { beforeSha256: before === undefined ? null : sha256Hex(before), beforeBytesBase64: beforeBytes },
        operations,
      },
    });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { schema: P96_SETUP_OWNERSHIP_SCHEMA, files, createdDirs: [] };
}

export function mergeProjectSetupOwnership(
  previous: P96OwnershipManifest | null,
  next: P96OwnershipManifest,
): { manifest: P96OwnershipManifest; changed: boolean } {
  if (previous === null) return { manifest: next, changed: true };
  const byPath = new Map<string, P96OwnershipEntry>();
  for (const entry of previous.files) byPath.set(entry.path, entry);
  const mergedFiles: P96OwnershipEntry[] = [];
  for (const entry of next.files) {
    const prior = byPath.get(entry.path);
    if (
      prior !== undefined &&
      prior.afterSha256 === entry.beforeSha256 &&
      prior.afterSha256 === entry.afterSha256
    ) {
      mergedFiles.push(prior);
    } else if (
      prior !== undefined &&
      prior.afterSha256 === entry.beforeSha256 &&
      entry.afterSha256 === entry.beforeSha256
    ) {
      mergedFiles.push(prior);
    } else {
      mergedFiles.push(entry);
    }
    byPath.delete(entry.path);
  }
  for (const leftover of byPath.values()) mergedFiles.push(leftover);
  mergedFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const merged: P96OwnershipManifest = {
    schema: P96_SETUP_OWNERSHIP_SCHEMA,
    files: mergedFiles,
    createdDirs: [...new Set([...previous.createdDirs, ...next.createdDirs])].sort(),
  };
  const changed = JSON.stringify(merged, null, 2) !== JSON.stringify(previous, null, 2);
  return { manifest: merged, changed };
}

export interface P96SetupUninstallFilePlan {
  path: string;
  action: "restore" | "remove" | "unchanged" | "refuse";
  reason?: string;
  beforeSha256?: string | null;
  currentSha256?: string | null;
  content?: string;
}
export interface P96SetupUninstallPlan {
  ok: boolean;
  files: P96SetupUninstallFilePlan[];
  refused: Array<{ path: string; reason: string }>;
  manifestPath: string;
  found: boolean;
}

export function safeOwnershipPath(rootDir: string, relPath: string): string {
  const root = resolve(rootDir);
  const target = isAbsolute(relPath) ? resolve(relPath) : resolve(root, relPath);
  const rel = relative(root, target);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`insecure manifest path: ${relPath}`);
  }
  return target;
}

export function planProjectSetupUninstall(
  manifest: P96OwnershipManifest,
  rootDir: string,
  currentFiles: Readonly<Record<string, string | Buffer | null>>,
): P96SetupUninstallPlan {
  const files: P96SetupUninstallFilePlan[] = [];
  const refused: Array<{ path: string; reason: string }> = [];
  for (const entry of manifest.files) {
    let target: string;
    try {
      target = safeOwnershipPath(rootDir, entry.path);
    } catch (error) {
      files.push({ path: entry.path, action: "refuse", reason: error instanceof Error ? error.message : String(error) });
      refused.push({ path: entry.path, reason: "insecure-path" });
      continue;
    }
    const currentRaw = currentFiles[entry.path];
    const current = currentRaw === null || currentRaw === undefined
      ? null
      : typeof currentRaw === "string"
        ? Buffer.from(currentRaw, "utf8")
        : currentRaw;
    const currentSha = current === null ? null : sha256Hex(current);
    if (current === null) {
      if (entry.existedBefore) {
        files.push({ path: target, action: "refuse", reason: "drifted-missing", currentSha256: null });
        refused.push({ path: target, reason: "missing" });
      } else {
        files.push({ path: target, action: "unchanged", currentSha256: null });
      }
      continue;
    }
    if (currentSha !== entry.afterSha256) {
      files.push({ path: target, action: "refuse", reason: "drifted", currentSha256: currentSha });
      refused.push({ path: target, reason: "drifted" });
      continue;
    }
    if (!entry.existedBefore) {
      files.push({ path: target, action: "remove", currentSha256: currentSha });
    } else {
      const beforeBytes = entry.beforeBytesBase64 === null ? Buffer.alloc(0) : Buffer.from(entry.beforeBytesBase64, "base64");
      if (entry.beforeSha256 !== sha256Hex(beforeBytes)) {
        files.push({ path: target, action: "refuse", reason: "invalid-before-bytes", currentSha256: currentSha });
        refused.push({ path: target, reason: "manifest-invalid" });
        continue;
      }
      files.push({
        path: target,
        action: "restore",
        beforeSha256: entry.beforeSha256,
        currentSha256: currentSha,
        content: beforeBytes.toString("utf8"),
      });
    }
  }
  return {
    ok: refused.length === 0,
    files,
    refused,
    manifestPath: join(rootDir, P96_SETUP_MANIFEST_PATH),
    found: true,
  };
}
