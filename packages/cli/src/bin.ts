#!/usr/bin/env bun
/**
 * `cortex` executable entry point.
 *
 * All argument handling lives in `commands.ts`; this file only bridges stdio
 * (including the Hermes CLI fallback, which pipes a JSON payload on stdin).
 */

import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

const homeDir = process.env.HOME ?? process.env.USERPROFILE ?? "";
const preexistingBunDir = homeDir.length === 0 ? true : existsSync(join(homeDir, ".bun"));
const xdgCacheHome = process.env.XDG_CACHE_HOME?.trim();
const cacheRoot = xdgCacheHome && xdgCacheHome.length > 0 ? xdgCacheHome : join(homeDir, ".cache");
const cacheRootExisted = cacheRoot.length === 0 ? true : existsSync(cacheRoot);
const bunCacheDir = join(cacheRoot, "bun");
const bunCacheExisted = cacheRoot.length === 0 ? true : existsSync(bunCacheDir);
process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH =
  process.env.BUN_RUNTIME_TRANSPILER_CACHE_PATH ?? "0";

const { runCli } = await import("./commands.ts");

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const bun = (globalThis as { Bun?: { stdin?: { text(): Promise<string> } } }).Bun;
  if (bun?.stdin) {
    try {
      return await bun.stdin.text();
    } catch {
      return "";
    }
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

const result = await runCli(process.argv.slice(2), {
  stdin: await readStdin(),
  stdout: (chunk) => process.stdout.write(chunk),
  stderr: (chunk) => process.stderr.write(chunk),
});

// A fresh HOME makes Bun emit its runtime transpiler cache under ~/.bun on
// first import; a read-only command (setup --preview) must leave zero new
// paths behind, so remove the cache directory only when it did not pre-exist.
if (!preexistingBunDir && homeDir.length > 0) {
  try {
    rmSync(join(homeDir, ".bun"), { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}
if (!bunCacheExisted && cacheRoot.length > 0) {
  try {
    rmSync(bunCacheDir, { recursive: true, force: true });
    if (!cacheRootExisted) rmSync(cacheRoot, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

process.exitCode = result.exitCode;
