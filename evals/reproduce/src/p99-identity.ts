/** Independent artifact resolver for packages installed in a disposable consumer root. */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { resolveReference } from "./p89-reference.ts";

export interface InstalledArtifactEntry {
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

function digestFile(realPath: string): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(realPath);
  } catch {
    throw new Error(`installed artifact is unreadable: ${realPath}`);
  }
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Resolve installed artifact entries beneath a disposable consumer root.
 * Returns canonical real paths in entry order and throws on invalid paths,
 * missing entries, duplicate names, digest mismatches and workspace escapes.
 */
export function verifyInstalledArtifacts(
  root: string,
  entries: readonly { name: string; path: string; sha256: string }[],
): string[] {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("installed artifact entries must be a non-empty list");
  }
  const seenNames = new Set<string>();
  const relativePaths: string[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const raw: unknown = entries[index];
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`installed artifact entry at index ${index} is invalid`);
    }
    const candidate = raw as { name?: unknown; path?: unknown; sha256?: unknown };
    const name = candidate.name;
    if (typeof name !== "string" || name.trim().length === 0) {
      throw new Error(`installed artifact entry at index ${index} has an invalid name`);
    }
    if (seenNames.has(name)) {
      throw new Error(`duplicate installed artifact name: ${name}`);
    }
    seenNames.add(name);
    const artifactPath = candidate.path;
    if (typeof artifactPath !== "string" || artifactPath.trim().length === 0) {
      throw new Error(`installed artifact "${name}" has an invalid path`);
    }
    const expected = candidate.sha256;
    if (typeof expected !== "string" || !SHA256_PATTERN.test(expected)) {
      throw new Error(`installed artifact "${name}" has an invalid sha256 digest`);
    }
    relativePaths.push(artifactPath);
  }
  const resolvedPaths = resolveReference(root, relativePaths);
  for (let index = 0; index < resolvedPaths.length; index += 1) {
    const entry = entries[index];
    const resolvedPath = resolvedPaths[index];
    if (entry === undefined || resolvedPath === undefined) {
      throw new Error(`installed artifact at index ${index} is missing`);
    }
    const actual = digestFile(resolvedPath);
    if (actual !== entry.sha256) {
      throw new Error(
        `installed artifact "${entry.name}" digest mismatch: observed ${actual}, expected ${entry.sha256}`,
      );
    }
  }
  return resolvedPaths;
}
