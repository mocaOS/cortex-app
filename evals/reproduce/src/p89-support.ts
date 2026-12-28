/** Shared isolation and child-process helpers for the p89 evaluation probes. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const P89_CHILD_TIMEOUT_MS = 15_000;

export function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeTempDir(dir: string | undefined): void {
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function privateEnv(
  home: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TZ: "UTC",
    NO_COLOR: "1",
    HOME: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    ...extra,
  };
}

export async function runChild(
  argv: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    label: string;
    timeoutMs?: number;
  },
): Promise<string> {
  const proc = Bun.spawn([...argv], {
    cwd: options.cwd,
    env: options.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timeoutMs = options.timeoutMs ?? P89_CHILD_TIMEOUT_MS;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // Child already exited.
    }
  }, timeoutMs);
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) throw new Error(`${options.label} timed out after ${timeoutMs}ms`);
    if (exitCode !== 0) {
      throw new Error(
        `${options.label} exited ${exitCode}: ${stderr.trim() || stdout.trim()}`,
      );
    }
    return stdout;
  } finally {
    clearTimeout(timer);
  }
}

export function parseJsonLine<T>(stdout: string, label: string): T {
  const line = stdout
    .trim()
    .split(/\r?\n/u)
    .filter((part) => part.trim().length > 0)
    .pop();
  if (line === undefined) throw new Error(`${label} produced no JSON line`);
  return JSON.parse(line) as T;
}
