/**
 * Shared source-prefix filtering.
 *
 * One matcher for the CLI, the MCP server and the SDK: an include/exclude
 * filter over `sourceUri` values must mean exactly the same thing on every
 * surface, and a belief is only as attributable as the evidence under it.
 *
 * Semantics (lifted verbatim from `packages/cli/src/server.ts`):
 *
 * - a prefix that carries a URI scheme is a true prefix match on a path
 *   boundary (`gitlab://org/repo-a` matches the repo itself and
 *   `gitlab://org/repo-a/CHANGELOG.md`, never `gitlab://org/repo-ab/…`);
 * - a bare path (`org/repo`) matches on a path-segment boundary;
 * - a prefix ending in `/` is already segment-bounded, so a plain containment
 *   check is exact (`org/repo/` never matches `org/repo-old/`).
 */

import { CortexError, type RecallItem } from "./types.ts";

export interface SourceFilter {
  include: string[];
  exclude: string[];
}

export interface SourceFilterInput {
  sourcePrefix?: string;
  includeSourcePrefixes?: readonly string[];
  include_source_prefixes?: readonly string[];
  excludeSourcePrefixes?: readonly string[];
  exclude_source_prefixes?: readonly string[];
}

/** Upper bound on each side of a filter; keeps a runaway client bounded. */
export const MAX_SOURCE_FILTER_ENTRIES = 200;

/**
 * Does `uri` belong to `prefix`?
 *
 * Pure, allocation-free for the common case, and never treats one path
 * segment as a prefix of its neighbour (`repo-a` vs `repo-ab`).
 */
export function matchesSourcePrefix(uri: string | undefined, prefix: string): boolean {
  if (typeof uri !== "string" || uri.length === 0) return false;
  if (typeof prefix !== "string" || prefix.length === 0) return false;
  if (prefix.includes("://")) {
    if (prefix.endsWith("/")) return uri.startsWith(prefix);
    return uri === prefix || uri.startsWith(`${prefix}/`);
  }
  // A bare path ending in `/` already stops on a segment boundary, so a plain
  // containment check is exact (`org/repo/` never matches `org/repo-old/`).
  if (prefix.endsWith("/")) return uri.includes(prefix);
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(^|[/:])${escaped}($|[/?#])`, "u").test(uri);
}

function normalizePrefixes(values: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= MAX_SOURCE_FILTER_ENTRIES) break;
  }
  return out;
}

/**
 * Parses the include/exclude source filter every surface accepts.
 *
 * `sourcePrefix` is the single-include shorthand. Both snake_case and
 * camelCase spellings are accepted (the HTTP/MCP wire uses snake_case, the SDK
 * uses camelCase). Entries are trimmed, deduplicated and capped at
 * `MAX_SOURCE_FILTER_ENTRIES`; the same entry on both sides is a caller error
 * because exclude-wins would silently make the include unreachable.
 */
export function parseSourceFilter(input: SourceFilterInput | undefined): SourceFilter {
  const source = input ?? {};
  const include = normalizePrefixes([
    ...(source.sourcePrefix ? [source.sourcePrefix] : []),
    ...(source.includeSourcePrefixes ?? []),
    ...(source.include_source_prefixes ?? []),
  ]);
  const exclude = normalizePrefixes([
    ...(source.excludeSourcePrefixes ?? []),
    ...(source.exclude_source_prefixes ?? []),
  ]);
  const includeSet = new Set(include);
  const conflict = exclude.find((prefix) => includeSet.has(prefix));
  if (conflict !== undefined) {
    throw new CortexError(
      "source_filter.conflict",
      `source prefix '${conflict}' is both included and excluded`,
      { sourcePrefix: conflict },
    );
  }
  return { include, exclude };
}

/**
 * Applies a parsed filter. Exclude always wins; an empty include list means
 * "everything not excluded".
 */
export function matchesSourceFilter(uri: string | undefined, filter: SourceFilter): boolean {
  if (uri !== undefined && filter.exclude.some((prefix) => matchesSourcePrefix(uri, prefix))) {
    return false;
  }
  if (filter.include.length === 0) return true;
  return filter.include.some((prefix) => matchesSourcePrefix(uri, prefix));
}

/**
 * Does one recall item survive the caller's source filter?
 *
 * One rule for every surface (daemon `/v1/recall`, MCP and the embedded SDK):
 *
 * - **Exclude is absolute.** If the item's own `sourceUri` or *any* citation
 *   of a belief falls under an excluded prefix, the item is dropped — even
 *   when another citation would satisfy an include list. A belief is only as
 *   attributable as the evidence under it, so one excluded source taints it.
 * - Evidence is attributable through its own `sourceUri`.
 * - A belief is attributable through its `citations` and survives an include
 *   filter when at least one cited evidence row survives the filter.
 * - An item with no attributable URI at all (an uncited belief, or an evidence
 *   row recorded without a source) survives an exclude-only filter (empty
 *   include list): there is no source to exclude and none to require. It never
 *   survives an include filter because its source cannot be proven.
 *
 * The prefix matching itself is {@link matchesSourceFilter} /
 * {@link matchesSourcePrefix}, so the path-boundary rules (`repo-a` never
 * matches `repo-ab`) hold on every surface.
 */
export function recallItemMatchesSourceFilter(
  item: Pick<RecallItem, "type" | "sourceUri" | "citations">,
  filter: SourceFilter,
): boolean {
  const citationUris =
    item.type === "belief"
      ? (item.citations ?? [])
          .map((citation) => citation.sourceUri)
          .filter((uri): uri is string => typeof uri === "string" && uri.length > 0)
      : [];
  const attributableUris = [
    ...(typeof item.sourceUri === "string" && item.sourceUri.length > 0 ? [item.sourceUri] : []),
    ...citationUris,
  ];
  const isExcluded = (uri: string): boolean =>
    filter.exclude.some((prefix) => matchesSourcePrefix(uri, prefix));
  if (attributableUris.some(isExcluded)) return false;
  if (filter.include.length === 0) return true;
  if (item.sourceUri !== undefined && matchesSourceFilter(item.sourceUri, filter)) return true;
  return citationUris.some((uri) => matchesSourceFilter(uri, filter));
}
