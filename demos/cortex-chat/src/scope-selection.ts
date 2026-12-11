/**
 * Scope selection for every Cortex Chat read surface (`cortex/multi-scope@1`).
 *
 * Reads accept one concrete scope, the `"*"` wildcard (all authorized scopes)
 * or an explicit subset (`scopeIds: [...]`). Writes stay strictly single-scope,
 * so this module is only ever used on read/ask paths.
 *
 * R1 rules enforced here (the demo forwards, it never silently rewrites):
 *  - any singular scope combined with any plural form is `400 invalid_request`;
 *  - an explicit empty list is `400 invalid_request`;
 *  - non-string or blank entries in a `scopeIds` array are `400 invalid_request`;
 *  - a wildcard array must be exactly `["*"]`; mixed arrays are
 *    `400 invalid_request`;
 *  - JSON bodies accept only `"*"` or `string[]` for `scopeIds`; comma-separated
 *    splitting is a query-parameter-only form.
 */

import { ALL_SCOPES_WILDCARD } from "@mocaos/cortex-core";

export const ALL_SCOPES = ALL_SCOPES_WILDCARD;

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

const SINGULAR_KEYS = ["scopeId", "scope_id", "scope"] as const;
const PLURAL_KEYS = ["scopeIds", "scope_ids", "scopes"] as const;

function firstString(body: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

/**
 * Normalize a plural scope payload.
 *
 * `commaSeparated` is only for query-string payloads (`?scopes=a,b`); a JSON
 * body must send `"*"` or a real `string[]`.
 */
function readPlural(
  body: Record<string, unknown>,
  commaSeparated: boolean,
): string[] | typeof ALL_SCOPES | undefined {
  let raw: unknown;
  let present = false;
  for (const key of PLURAL_KEYS) {
    if (body[key] !== undefined && body[key] !== null) {
      raw = body[key];
      present = true;
      break;
    }
  }
  if (!present) return undefined;

  let entries: string[];
  if (typeof raw === "string") {
    if (raw.trim() === ALL_SCOPES) return ALL_SCOPES;
    if (!commaSeparated) {
      throw new ScopeSelectionError('scopeIds must be an array of scope ids or "*"');
    }
    entries = raw.split(",").map((entry) => entry.trim());
  } else if (Array.isArray(raw)) {
    entries = raw.map((entry) => {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        throw new ScopeSelectionError(
          "scopeIds entries must be non-empty scope id strings",
        );
      }
      return entry.trim();
    });
  } else {
    throw new ScopeSelectionError('scopeIds must be an array of scope ids or "*"');
  }

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    deduped.push(entry);
  }
  if (deduped.length === 0) {
    throw new ScopeSelectionError("scopeIds must not be an empty list");
  }
  if (deduped.includes(ALL_SCOPES)) {
    // `["*"]` is the only legal wildcard array; mixing it with concrete scopes
    // would silently widen a focused request.
    if (deduped.length !== 1) {
      throw new ScopeSelectionError(
        'scopeIds must be exactly ["*"] when the wildcard is used',
      );
    }
    return ALL_SCOPES;
  }
  return deduped;
}

/**
 * Normalize a request body (or query payload) into a scope selection.
 *
 * `fallback` is used only when the caller supplied no scope parameter at all;
 * an explicit `"*"` always wins over the fallback. `options.commaSeparated`
 * enables the query-string `?scopes=a,b` form (never a JSON body).
 */
export function parseScopeSelection(
  body: Record<string, unknown>,
  fallback: string,
  options: { commaSeparated?: boolean } = {},
): ScopeSelection {
  const singular = firstString(body, SINGULAR_KEYS);
  const plural = readPlural(body, options.commaSeparated === true);

  if (singular !== undefined && plural !== undefined) {
    throw new ScopeSelectionError(
      "scopeId cannot be combined with scopeIds on a read request",
    );
  }
  if (plural === ALL_SCOPES) return { scopeId: ALL_SCOPES };
  if (Array.isArray(plural)) return { scopeIds: plural };
  return { scopeId: singular ?? fallback };
}

/** True when the selection federates across more than one scope. */
export function isMultiScope(selection: ScopeSelection): boolean {
  return (
    Boolean(selection.scopeIds && selection.scopeIds.length > 0) ||
    selection.scopeId === ALL_SCOPES
  );
}
