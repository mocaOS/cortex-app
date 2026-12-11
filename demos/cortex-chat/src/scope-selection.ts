/**
 * Scope selection for every Cortex Chat read surface (`cortex/multi-scope@1`).
 *
 * Reads accept one concrete scope, the `"*"` wildcard (all authorized scopes)
 * or an explicit subset (`scopeIds: [...]`). Writes stay strictly single-scope,
 * so this module is only ever used on read/ask paths.
 *
 * R1 rules enforced here (the demo forwards, it never silently rewrites):
 *  - a concrete singular scope plus a plural list is `400 invalid_request`;
 *  - an explicit empty list is `400 invalid_request`;
 *  - `"*"` anywhere in the plural form means "all scopes";
 *  - alias spellings (`scope`, `scopeId`, `scope_id`, `scopes`, `scopeIds`,
 *    `scope_ids`) normalize to the same selection.
 */

export const ALL_SCOPES = "*" as const;

export interface ScopeSelection {
  /** Singular scope id (concrete or `"*"`), absent when a plural list won. */
  scopeId?: string;
  /** Explicit plural scope list; never empty, order preserved, deduplicated. */
  scopeIds?: string[];
}

export class ScopeSelectionError extends Error {
  readonly code = "invalid_request";

  constructor(message: string) {
    super(message);
    this.name = "ScopeSelectionError";
  }
}

function firstString(body: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function readPlural(body: Record<string, unknown>): string[] | "*" | undefined {
  const raw = body["scopeIds"] ?? body["scope_ids"] ?? body["scopes"];
  if (raw === undefined || raw === null) return undefined;
  if (raw === ALL_SCOPES) return ALL_SCOPES;
  if (typeof raw === "string") {
    // Comma-separated query-string form.
    const entries = raw
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
    if (entries.length === 0) {
      throw new ScopeSelectionError("scopeIds must not be an empty list");
    }
    if (entries.includes(ALL_SCOPES)) return ALL_SCOPES;
    return entries;
  }
  if (!Array.isArray(raw)) {
    throw new ScopeSelectionError('scopeIds must be an array of scope ids or "*"');
  }
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) continue;
    const scopeId = entry.trim();
    if (scopeId === ALL_SCOPES) return ALL_SCOPES;
    if (seen.has(scopeId)) continue;
    seen.add(scopeId);
    entries.push(scopeId);
  }
  if (entries.length === 0) {
    throw new ScopeSelectionError("scopeIds must not be an empty array");
  }
  return entries;
}

/**
 * Normalize a request body (or query payload) into a scope selection.
 *
 * `fallback` is used only when the caller supplied no scope parameter at all;
 * an explicit `"*"` always wins over the fallback.
 */
export function parseScopeSelection(
  body: Record<string, unknown>,
  fallback: string,
): ScopeSelection {
  const singular = firstString(body, ["scopeId", "scope_id", "scope"]);
  const plural = readPlural(body);

  if (plural === ALL_SCOPES) {
    if (singular !== undefined && singular !== ALL_SCOPES) {
      throw new ScopeSelectionError(
        "scopeId cannot be combined with scopeIds on a read request",
      );
    }
    return { scopeId: ALL_SCOPES };
  }
  if (Array.isArray(plural)) {
    if (singular !== undefined && singular !== ALL_SCOPES) {
      throw new ScopeSelectionError(
        "scopeId cannot be combined with scopeIds on a read request",
      );
    }
    return { scopeIds: plural };
  }
  return { scopeId: singular ?? fallback };
}

/** True when the selection federates across more than one scope. */
export function isMultiScope(selection: ScopeSelection): boolean {
  return Boolean(selection.scopeIds && selection.scopeIds.length > 0) || selection.scopeId === ALL_SCOPES;
}
