#!/usr/bin/env bun
/**
 * Disposable action worlds for lane 7 (first attempted effect).
 *
 * Each call builds a fresh temporary directory, writes the initial flat file
 * state, performs every requested edit as a real filesystem write, and
 * independently compares the complete resulting directory state with the
 * expected state after each attempt. Nothing is executed on the host and no
 * user project is touched.
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface ActionEdit {
  path: string;
  content: string;
}

export interface FirstEditInput {
  initial: Record<string, string>;
  expected: Record<string, string>;
  actions: readonly ActionEdit[];
}

export interface FirstEditObservation {
  firstPassed: boolean;
  eventualPassed: boolean;
  attempts: number;
}

const FLAT_NAME = /^[^/\\\0]+$/;

function assertFlatPath(path: unknown, label: string): string {
  if (typeof path !== "string" || path.length === 0) {
    throw new Error(`${label}: path must be a non-empty flat filename`);
  }
  if (path === "." || path === ".." || !FLAT_NAME.test(path)) {
    throw new Error(`${label}: path ${JSON.stringify(path)} is not a flat filename`);
  }
  return path;
}

function assertFlatState(state: unknown, label: string): Record<string, string> {
  if (typeof state !== "object" || state === null || Array.isArray(state)) {
    throw new Error(`${label}: must be a flat filename map`);
  }
  const normalized: Record<string, string> = {};
  for (const [path, content] of Object.entries(state as Record<string, unknown>)) {
    const name = assertFlatPath(path, label);
    if (typeof content !== "string") {
      throw new Error(`${label}: content for ${JSON.stringify(name)} must be a string`);
    }
    normalized[name] = content;
  }
  return normalized;
}

function assertActions(actions: unknown): ActionEdit[] {
  if (!Array.isArray(actions)) {
    throw new Error("actions: must be an array");
  }
  return actions.map((action: unknown, index: number) => {
    if (typeof action !== "object" || action === null || Array.isArray(action)) {
      throw new Error(`actions[${index}]: must be an edit object`);
    }
    const record = action as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, "path") ||
        !Object.prototype.hasOwnProperty.call(record, "content")) {
      throw new Error(`actions[${index}]: requires path and content`);
    }
    const path = assertFlatPath(record["path"], `actions[${index}]`);
    if (typeof record["content"] !== "string") {
      throw new Error(`actions[${index}]: content must be a string`);
    }
    return { path, content: record["content"] };
  });
}

function writeFlatState(world: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(world, name), content, "utf8");
  }
}

/**
 * Independent complete-state observation: reads every entry actually present
 * in the disposable directory and rejects non-file entries rather than
 * trusting an in-memory write log.
 */
export function matchesExpectedState(world: string, expected: Record<string, string>): boolean {
  const entries = readdirSync(world, { withFileTypes: true });
  if (entries.length !== Object.keys(expected).length) return false;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) return false;
    const name = entry.name;
    if (!Object.prototype.hasOwnProperty.call(expected, name)) return false;
    if (seen.has(name)) return false;
    seen.add(name);
    const actual = readFileSync(join(world, name));
    const expectedContent = expected[name];
    if (expectedContent === undefined) return false;
    const wanted = Buffer.from(expectedContent, "utf8");
    if (Buffer.compare(actual, wanted) !== 0) return false;
  }
  return seen.size === Object.keys(expected).length;
}

export function readFlatFileBytes(world: string, path: string): Buffer {
  const name = assertFlatPath(path, "readFlatFileBytes");
  return readFileSync(join(world, name));
}

export function readFlatFileState(
  world: string,
  names: readonly string[],
): Record<string, Buffer> {
  const out: Record<string, Buffer> = {};
  for (const name of names) {
    const safe = assertFlatPath(name, "readFlatFileState");
    out[safe] = readFileSync(join(world, safe));
  }
  return out;
}

export async function observeFirstEdit(input: FirstEditInput): Promise<FirstEditObservation> {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw new Error("input: must be an object");
  }
  const initial = assertFlatState(input.initial, "initial");
  const expected = assertFlatState(input.expected, "expected");
  const actions = assertActions(input.actions);
  // Expected overrides initial; initial-only keys are untouched siblings that
  // must remain byte-identical in the complete world comparison.
  const target = { ...initial, ...expected };

  const world = mkdtempSync(join(tmpdir(), "cortex-p99-action-"));
  try {
    writeFlatState(world, initial);

    let firstPassed = false;
    let attempts = 0;
    let matched = false;

    for (let index = 0; index < actions.length; index += 1) {
      const action = actions[index];
      if (action === undefined) continue;
      attempts += 1;
      writeFileSync(join(world, action.path), action.content, "utf8");

      const passed = matchesExpectedState(world, target);
      if (index === 0) firstPassed = passed;
      matched = passed;
    }

    return { firstPassed, eventualPassed: matched, attempts };
  } finally {
    rmSync(world, { recursive: true, force: true });
  }
}
