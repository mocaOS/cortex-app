/**
 * Independent positive control for `cortex setup --preview` / `--apply`.
 *
 * Runs the real CLI entry point in subprocesses with a disposable HOME and
 * project directory. The observed contract is:
 *   1. `setup --preview` writes nothing and reports the owned diff it would apply.
 *   2. `setup --apply` reports the exact same owned diff and writes those bytes.
 *   3. Tools-only defaults create no lifecycle hooks and no repository seed.
 *   4. A second `setup --apply` reports a zero-change no-op and leaves every byte
 *      in HOME and the project untouched.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

const CLI_BIN = resolve(import.meta.dir, "..", "src", "bin.ts");

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) cleanup();
  }
});

type JsonObject = Record<string, unknown>;

interface CliRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface ExtractedEntry {
  rawPath: string;
  action?: string;
  content?: string;
  diff?: unknown;
}

interface DiffExtraction {
  entries: ExtractedEntry[];
  sawDiffArray: boolean;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function runSetup(
  args: readonly string[],
  cwd: string,
  env: Record<string, string | undefined>,
): CliRun {
  const child = spawnSync(process.execPath, [CLI_BIN, "setup", ...args, "--json"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (child.error) throw child.error;
  return {
    status: child.status,
    stdout: String(child.stdout ?? ""),
    stderr: String(child.stderr ?? ""),
  };
}

function assertExit0(run: CliRun, label: string): void {
  if (run.status !== 0) {
    throw new Error(
      `${label} failed with exit ${String(run.status)}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`,
    );
  }
}

function parseJsonOutput(run: CliRun, label: string): JsonObject {
  const text = run.stdout.trim();
  const lines = text.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const parsed: unknown = JSON.parse(lines[i] as string);
      if (isObject(parsed)) return parsed;
    } catch {
      /* Try the previous line. */
    }
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isObject(parsed)) return parsed;
  } catch {
    /* Fall through to a descriptive error. */
  }
  throw new Error(
    `${label} did not print a JSON result object\nexit=${String(run.status)}\nstdout:\n${run.stdout}\nstderr:\n${run.stderr}`,
  );
}

function assertSuccess(payload: JsonObject, label: string): void {
  if (payload.success === false || payload.ok === false) {
    throw new Error(`${label} reported failure: ${JSON.stringify(payload)}`);
  }
}

function buildIsolatedEnv(home: string, temp: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (key.startsWith("CORTEX_")) continue;
    env[key] = value;
  }
  for (const key of [
    "HERMES_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_STATE_HOME",
    "XDG_CACHE_HOME",
    "PWD",
  ]) {
    delete env[key];
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.TMPDIR = temp;
  env.TMP = temp;
  env.TEMP = temp;
  env.NO_COLOR = "1";
  env.CI = "1";
  return env;
}

function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const visit = (absolute: string, rel: string): void => {
    const stat = lstatSync(absolute);
    const key = rel.length > 0 ? rel : ".";
    if (stat.isSymbolicLink()) {
      out[key] = `symlink:${readlinkSync(absolute)}`;
      return;
    }
    if (stat.isDirectory()) {
      out[key] = "dir";
      const names = readdirSync(absolute).sort();
      for (const name of names) {
        visit(join(absolute, name), rel.length > 0 ? `${rel}/${name}` : name);
      }
      return;
    }
    if (stat.isFile()) {
      const bytes = readFileSync(absolute);
      const digest = createHash("sha256").update(bytes).digest("hex");
      out[key] = `file:${stat.size}:${digest}`;
      return;
    }
    out[key] = `other:${stat.mode}`;
  };
  visit(root, "");
  return out;
}

function listRegularFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (absolute: string, rel: string): void => {
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const name of readdirSync(absolute).sort()) {
        visit(join(absolute, name), rel.length > 0 ? `${rel}/${name}` : name);
      }
      return;
    }
    if (stat.isFile()) out.push(rel);
  };
  visit(root, "");
  return out;
}

function entryFromRecord(record: JsonObject): ExtractedEntry | undefined {
  if (typeof record.path !== "string" || record.path.length === 0) return undefined;
  const action =
    typeof record.action === "string"
      ? record.action
      : typeof record.status === "string"
        ? record.status
        : typeof record.change === "string"
          ? record.change
          : typeof record.op === "string"
            ? record.op
            : typeof record.operation === "string"
              ? record.operation
              : typeof record.kind === "string"
                ? record.kind
                : typeof record.type === "string"
                  ? record.type
                  : undefined;
  const content =
    typeof record.content === "string"
      ? record.content
      : typeof record.after === "string"
        ? record.after
        : typeof record.next === "string"
          ? record.next
          : typeof record.newContent === "string"
            ? record.newContent
            : undefined;
  const diff =
    record.diff !== undefined
      ? record.diff
      : record.patch !== undefined
        ? record.patch
        : record.changes !== undefined
          ? record.changes
          : undefined;
  if (action === undefined && content === undefined && diff === undefined) return undefined;
  return {
    rawPath: record.path,
    ...(action !== undefined ? { action } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(diff !== undefined ? { diff } : {}),
  };
}

function extractDiffEntries(parsed: JsonObject): DiffExtraction {
  const diffKey = /(diff|preview|change|owned|plan|file|entr|write|patch)/i;
  const candidates: Array<{ key: string; entries: ExtractedEntry[]; hasContent: number }> = [];
  let sawDiffArray = false;

  const visit = (node: unknown, key: string, depth: number): void => {
    if (depth > 8) return;
    if (Array.isArray(node)) {
      if (node.length === 0) {
        if (diffKey.test(key)) sawDiffArray = true;
        return;
      }
      const mapped: ExtractedEntry[] = [];
      for (const item of node) {
        if (!isObject(item)) {
          mapped.length = 0;
          break;
        }
        const entry = entryFromRecord(item);
        if (entry === undefined) {
          mapped.length = 0;
          break;
        }
        mapped.push(entry);
      }
      if (mapped.length === node.length && mapped.length > 0) {
        candidates.push({
          key,
          entries: mapped,
          hasContent: mapped.filter((entry) => entry.content !== undefined).length,
        });
        if (diffKey.test(key)) sawDiffArray = true;
        return;
      }
      for (const item of node) visit(item, key, depth + 1);
      return;
    }
    if (!isObject(node)) return;

    const objectEntries = Object.entries(node);
    if (objectEntries.length > 0) {
      const mapped: ExtractedEntry[] = [];
      for (const [mapKey, value] of objectEntries) {
        const pathLike =
          mapKey.includes("/") || mapKey.includes("\\") || mapKey.startsWith(".") || mapKey.endsWith(".json");
        if (!pathLike || !isObject(value)) {
          mapped.length = 0;
          break;
        }
        const pathValue = typeof value.path === "string" ? value.path : mapKey;
        const entry = entryFromRecord({ ...value, path: pathValue });
        if (entry === undefined) {
          mapped.length = 0;
          break;
        }
        mapped.push(entry);
      }
      if (mapped.length === objectEntries.length && mapped.length > 0) {
        candidates.push({
          key,
          entries: mapped,
          hasContent: mapped.filter((entry) => entry.content !== undefined).length,
        });
        return;
      }
    }

    for (const [childKey, child] of objectEntries) {
      visit(child, childKey, depth + 1);
    }
  };

  visit(parsed, "", 0);
  if (candidates.length === 0) return { entries: [], sawDiffArray };
  const score = (candidate: { key: string; entries: ExtractedEntry[]; hasContent: number }): number =>
    candidate.entries.length * 10 +
    candidate.hasContent * 20 +
    (/(preview|diff)/i.test(candidate.key) ? 15 : 0) +
    (diffKey.test(candidate.key) ? 5 : 0);
  candidates.sort((a, b) => score(b) - score(a));
  return { entries: candidates[0]?.entries ?? [], sawDiffArray };
}

function normalizeReportedPath(raw: string, home: string, project: string, root: string): string {
  let value = raw.trim();
  if (value === "~") value = home;
  else if (value.startsWith("~/")) value = join(home, value.slice(2));
  if (!isAbsolute(value)) {
    return value.replaceAll("\\", "/").replace(/^\.\//u, "");
  }
  const rel = relative(root, value);
  if (rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    return rel.split(sep).join("/");
  }
  return value.replaceAll("\\", "/");
}

function canonicalAction(action: string): string {
  const value = action.trim().toLowerCase();
  if (/^(create|created|add|added|new)$/u.test(value)) return "create";
  if (/^(merge|merged|update|updated|modify|modified)$/u.test(value)) return "merge";
  if (/^(remove|removed|delete|deleted)$/u.test(value)) return "remove";
  if (/^(unchanged|same|noop|no-op|none|identical|skip|skipped|keep)$/u.test(value)) return "unchanged";
  return value;
}

function normalizeEntries(
  entries: readonly ExtractedEntry[],
  home: string,
  project: string,
  root: string,
): Array<{ path: string; action: string | null; content: string | null; diff: unknown }> {
  return entries
    .map((entry) => ({
      path: normalizeReportedPath(entry.rawPath, home, project, root),
      action: entry.action === undefined ? null : canonicalAction(entry.action),
      content: entry.content ?? null,
      diff: entry.content === undefined && entry.diff !== undefined ? entry.diff : null,
    }))
    .sort((a, b) => {
      if (a.path !== b.path) return a.path < b.path ? -1 : 1;
      return JSON.stringify(a) < JSON.stringify(b) ? -1 : JSON.stringify(a) > JSON.stringify(b) ? 1 : 0;
    });
}

function resolveExistingReportedPath(
  rawPath: string,
  root: string,
  home: string,
  project: string,
): string | undefined {
  let expanded = rawPath.trim();
  if (expanded === "~") expanded = home;
  else if (expanded.startsWith("~/")) expanded = join(home, expanded.slice(2));
  const candidates = isAbsolute(expanded)
    ? [expanded]
    : [resolve(project, expanded), resolve(home, expanded), resolve(root, expanded)];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      if (lstatSync(candidate).isFile()) return candidate;
    } catch {
      /* Try next candidate. */
    }
  }
  const normalized = expanded.replaceAll("\\", "/").replace(/^\.\//u, "");
  for (const rel of listRegularFiles(root)) {
    if (rel === normalized || rel.endsWith(`/${normalized}`)) return join(root, rel);
  }
  return undefined;
}

function assertNoTrueBooleanForKeys(node: unknown, pattern: RegExp, depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(node)) {
    for (const item of node) assertNoTrueBooleanForKeys(item, pattern, depth + 1);
    return;
  }
  if (!isObject(node)) return;
  for (const [key, value] of Object.entries(node)) {
    if (pattern.test(key) && value === true) {
      throw new Error(`tools-only default unexpectedly enabled ${key}`);
    }
    assertNoTrueBooleanForKeys(value, pattern, depth + 1);
  }
}

function reportShowsZeroChange(parsed: JsonObject, extraction: DiffExtraction): boolean {
  const unchangedActions = new Set(["unchanged", "same", "noop", "no-op", "none", "identical", "skip", "skipped", "keep"]);
  const changedCountKey =
    /^(changed|changes|changedcount|changedfiles|fileschanged|applied|appliedcount|written|writtencount|created|createdcount|merged|mergedcount|updated|updatedcount|modified|diffcount|changecount|dirty)$/i;

  let zeroSignal = false;
  let changedSignal = false;

  if (extraction.entries.length > 0) {
    const actions = extraction.entries
      .map((entry) => (entry.action === undefined ? undefined : canonicalAction(entry.action)))
      .filter((action): action is string => action !== undefined);
    if (actions.length === extraction.entries.length) {
      if (actions.every((action) => unchangedActions.has(action))) zeroSignal = true;
      if (actions.some((action) => action === "create" || action === "merge" || action === "remove")) {
        changedSignal = true;
      }
    }
  }

  const visit = (node: unknown, key: string, depth: number): void => {
    if (depth > 8) return;
    if (Array.isArray(node)) {
      const lowerKey = key.toLowerCase();
      if (
        node.length === 0 &&
        /(diff|change|applied|written|created|merged|updated|modified|owned|preview|file)/i.test(lowerKey)
      ) {
        zeroSignal = true;
      }
      const actions = node
        .map((item) =>
          isObject(item) && typeof item.action === "string" ? canonicalAction(item.action) : undefined,
        )
        .filter((action): action is string => action !== undefined);
      if (node.length > 0 && actions.length === node.length) {
        if (actions.every((action) => unchangedActions.has(action))) zeroSignal = true;
        if (actions.some((action) => action === "create" || action === "merge" || action === "remove")) {
          changedSignal = true;
        }
      }
      for (const item of node) visit(item, key, depth + 1);
      return;
    }
    if (!isObject(node)) return;
    for (const [childKey, value] of Object.entries(node)) {
      const lowerKey = childKey.toLowerCase();
      if (typeof value === "boolean") {
        if (
          (lowerKey === "noop" ||
            lowerKey === "no-op" ||
            lowerKey === "zerochange" ||
            lowerKey === "zero-change") &&
          value
        ) {
          zeroSignal = true;
        }
        if ((lowerKey === "changed" || lowerKey === "haschanges" || lowerKey === "dirty") && value === false) {
          zeroSignal = true;
        }
        if ((lowerKey === "changed" || lowerKey === "haschanges" || lowerKey === "dirty") && value === true) {
          changedSignal = true;
        }
      }
      if (typeof value === "number" && changedCountKey.test(lowerKey)) {
        if (value === 0) zeroSignal = true;
        else if (value > 0) changedSignal = true;
      }
      visit(value, childKey, depth + 1);
    }
  };
  visit(parsed, "", 0);

  if (changedSignal) return false;
  return zeroSignal;
}

describe("p107-17 setup preview/apply positive control", () => {
  test("preview and apply report identical owned diffs; tools-only defaults apply; repeat apply is a zero-change no-op", () => {
    const root = mkdtempSync(join(tmpdir(), "cortex-p107-17-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const home = join(root, "home");
    const project = join(root, "project");
    const temp = join(root, "tmp");
    mkdirSync(home, { recursive: true });
    mkdirSync(project, { recursive: true });
    mkdirSync(temp, { recursive: true });

    // One existing user-owned host config makes the default target unambiguous
    // without opting into lifecycle hooks or repository seed.
    const claudeDir = join(home, ".claude");
    const settingsPath = join(claudeDir, "settings.json");
    mkdirSync(claudeDir, { recursive: true });
    const userSettings = `${JSON.stringify({ theme: "dark" }, null, 2)}\n`;
    writeFileSync(settingsPath, userSettings);

    const env = buildIsolatedEnv(home, temp);

    // 1. Preview must be read-only and report the planned owned diff.
    const beforePreview = snapshotTree(root);
    const previewRun = runSetup(["--preview"], project, env);
    assertExit0(previewRun, "setup --preview");
    const previewJson = parseJsonOutput(previewRun, "setup --preview");
    assertSuccess(previewJson, "setup --preview");
    const afterPreview = snapshotTree(root);
    expect(afterPreview).toEqual(beforePreview);

    const previewExtraction = extractDiffEntries(previewJson);
    expect(previewExtraction.entries.length).toBeGreaterThan(0);

    // 2. Apply reports the identical owned diff and writes the reported bytes.
    const applyRun = runSetup(["--apply"], project, env);
    assertExit0(applyRun, "setup --apply");
    const applyJson = parseJsonOutput(applyRun, "setup --apply");
    assertSuccess(applyJson, "setup --apply");

    const applyExtraction = extractDiffEntries(applyJson);
    expect(applyExtraction.entries.length).toBe(previewExtraction.entries.length);
    expect(normalizeEntries(applyExtraction.entries, home, project, root)).toEqual(
      normalizeEntries(previewExtraction.entries, home, project, root),
    );

    const afterApply = snapshotTree(root);
    expect(afterApply).not.toEqual(afterPreview);
    const changedPaths = Object.keys(afterApply).filter(
      (path) => afterApply[path] !== afterPreview[path] && afterApply[path] !== "dir",
    );
    expect(changedPaths.length).toBeGreaterThan(0);

    for (const entry of applyExtraction.entries) {
      const actualPath = resolveExistingReportedPath(entry.rawPath, root, home, project);
      expect(actualPath).toBeDefined();
      if (actualPath !== undefined && entry.content !== undefined) {
        expect(readFileSync(actualPath, "utf8")).toBe(entry.content);
      }
      if (actualPath !== undefined && actualPath.endsWith(".json")) {
        expect(() => JSON.parse(readFileSync(actualPath, "utf8"))).not.toThrow();
      }
    }

    // 3. Tools-only defaults: no enabled lifecycle hooks, no repository seed,
    // and the pre-existing user settings are left untouched.
    assertNoTrueBooleanForKeys(
      previewJson,
      /^(hooksEnabled|enableLifecycleHooks|lifecycleHooksEnabled|repoSeedEnabled|enableRepoSeed)$/i,
    );
    assertNoTrueBooleanForKeys(
      applyJson,
      /^(hooksEnabled|enableLifecycleHooks|lifecycleHooksEnabled|repoSeedEnabled|enableRepoSeed)$/i,
    );
    expect(readFileSync(settingsPath, "utf8")).toBe(userSettings);
    const appliedFiles = listRegularFiles(root).filter((path) => !path.startsWith("tmp/"));
    for (const rel of appliedFiles) {
      expect(rel.endsWith(".cortex/repo-seed.json") || rel === ".cortex/repo-seed.json").toBe(false);
      if (rel.endsWith(".json")) {
        const text = readFileSync(join(root, rel), "utf8");
        expect(text).not.toContain("project standing brief");
        expect(text).not.toContain("session_checkpoint");
      }
    }

    // 4. Repeating apply is a zero-change no-op: byte-identical tree and an
    // explicit unchanged / zero-changed report.
    const beforeRepeat = snapshotTree(root);
    const repeatRun = runSetup(["--apply"], project, env);
    assertExit0(repeatRun, "second setup --apply");
    const repeatJson = parseJsonOutput(repeatRun, "second setup --apply");
    assertSuccess(repeatJson, "second setup --apply");
    const afterRepeat = snapshotTree(root);
    expect(afterRepeat).toEqual(beforeRepeat);

    const repeatExtraction = extractDiffEntries(repeatJson);
    expect(
      reportShowsZeroChange(repeatJson, repeatExtraction),
      `second setup --apply must report a zero-change no-op; saw:\n${repeatRun.stdout}`,
    ).toBe(true);
  });
});
