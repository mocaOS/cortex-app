/** Isolated reference loader resolving relative installed JS/TS entries to real paths. */

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

function isPathInside(root: string, target: string): boolean {
  if (target === root) return true;
  const rel = relative(root, target);
  return rel.length > 0 && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isAbsoluteLike(entry: string): boolean {
  return (
    isAbsolute(entry) ||
    entry.startsWith("/") ||
    entry.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/u.test(entry)
  );
}

export function resolveReference(root: string, entries: readonly string[]): string[] {
  if (typeof root !== "string" || root.trim().length === 0) {
    throw new Error("reference root must be non-empty");
  }
  const lexicalRoot = resolve(root);
  let realRoot: string;
  try {
    realRoot = realpathSync(lexicalRoot);
  } catch {
    throw new Error(`reference root missing or unreadable: ${lexicalRoot}`);
  }
  if (!statSync(realRoot).isDirectory()) {
    throw new Error(`reference root is not a directory: ${lexicalRoot}`);
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("reference entries must be a non-empty list");
  }
  const resolvedPaths: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw new Error("reference entry must be a non-empty string");
    }
    if (entry.includes("\0")) throw new Error(`reference entry has a null byte: ${entry}`);
    if (isAbsoluteLike(entry)) throw new Error(`reference entry must be relative: ${entry}`);
    if (entry.split(/[\\/]/u).some((segment) => segment === "..")) {
      throw new Error(`reference entry contains traversal: ${entry}`);
    }
    const lexical = resolve(realRoot, entry);
    if (!isPathInside(realRoot, lexical)) {
      throw new Error(`reference entry escapes root: ${entry}`);
    }
    let canonical: string;
    try {
      canonical = realpathSync(lexical);
    } catch {
      throw new Error(`reference entry is missing: ${entry}`);
    }
    if (!isPathInside(realRoot, canonical)) {
      throw new Error(`reference entry resolves outside root: ${entry}`);
    }
    const entryStat = statSync(canonical);
    if (entryStat.isDirectory()) throw new Error(`reference entry is a directory: ${entry}`);
    if (!entryStat.isFile()) throw new Error(`reference entry is not a regular file: ${entry}`);
    resolvedPaths.push(canonical);
  }
  return resolvedPaths;
}
