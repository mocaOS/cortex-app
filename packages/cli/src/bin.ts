#!/usr/bin/env bun
/**
 * `cortex` executable entry point.
 *
 * All argument handling lives in `commands.ts`; this file only bridges stdio
 * (including the Hermes CLI fallback, which pipes a JSON payload on stdin).
 */

import { runCli } from "./commands.ts";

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

process.exitCode = result.exitCode;
