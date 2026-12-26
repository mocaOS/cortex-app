/**
 * Exact code-identifier preservation and transfer-suite custody.
 *
 * Extracts code-like identifiers (qualified symbols, versioned paths,
 * snake_case, camelCase/PascalCase and digit-bearing hyphen codes) while
 * preserving exact punctuation and casing. Scoring requires verbatim,
 * case-sensitive, boundary-aligned presence in the document.
 *
 * Pure, deterministic and JSON-serializable: no I/O, clock, randomness or
 * environment reads.
 */

export const P79_CODE_IDENTIFIER_SCHEMA = "cortex/p79-code-identifier@1" as const;

export interface CodeIdentifierMatchResult {
  schema: typeof P79_CODE_IDENTIFIER_SCHEMA;
  queryIdentifiers: string[];
  matchedIdentifiers: string[];
  exactMatchRatio: number;
  versionedPathsMatched: string[];
}

export interface TransferCustodyAudit {
  schema: typeof P79_CODE_IDENTIFIER_SCHEMA;
  valid: boolean;
  devReuseDetected: boolean;
  benchmarkRoutingDetected: boolean;
  reasons: string[];
}

interface IdentifierMatch {
  index: number;
  end: number;
  value: string;
}

const VERSIONED_PATH_PATTERN =
  /(?<![A-Za-z0-9_.\-/$])\/?([A-Za-z0-9_.-]+\/)*v\d+\.\d+(?:\.\d+)?\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*/g;

const VERSIONED_PATH_TEST =
  /(?:^|\/)v\d+\.\d+(?:\.\d+)?\/[A-Za-z0-9_.-]/;

const STANDALONE_VERSION_PATTERN =
  /(?<![A-Za-z0-9_.\-/$])v\d+\.\d+(?:\.\d+)?(?![A-Za-z0-9_.\-])/g;

const FILE_PATH_PATTERN =
  /(?<![A-Za-z0-9_.\-/$])(?:(?:\.{1,2}\/|\/)(?:[A-Za-z0-9_.-]+\/)*|(?:[A-Za-z0-9_.-]+\/)+)[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+(?![A-Za-z0-9_\-/$]|::)/g;

const QUALIFIED_SYMBOL_PATTERN =
  /(?<![A-Za-z0-9_$])[A-Za-z_$][A-Za-z0-9_$-]*(?:(?:::|\.)[A-Za-z_$][A-Za-z0-9_$]*)+(?![A-Za-z0-9_$])/g;

const SNAKE_CASE_PATTERN =
  /(?<![A-Za-z0-9_$])_?[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+(?![A-Za-z0-9_$])/g;

const CAMEL_CASE_PATTERN =
  /(?<![A-Za-z0-9_$])(?:[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*|[A-Z]{2,}[a-z][A-Za-z0-9]*)(?![A-Za-z0-9_$])/g;

const HYPHEN_CODE_PATTERN =
  /(?<![A-Za-z0-9_$-])[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+(?![A-Za-z0-9_$-])/g;

function trimTrailingPunctuation(value: string): string {
  return value.replace(/[.,;:!?]+$/u, "");
}

function overlapsExisting(
  existing: readonly IdentifierMatch[],
  start: number,
  end: number,
): boolean {
  for (const match of existing) {
    if (start < match.end && end > match.index) return true;
  }
  return false;
}

function collectMatches(
  text: string,
  pattern: RegExp,
  existing: IdentifierMatch[],
  accept?: (value: string) => boolean,
): void {
  pattern.lastIndex = 0;
  for (const rawMatch of text.matchAll(pattern)) {
    const rawValue = rawMatch[0];
    const start = rawMatch.index ?? 0;
    const value = trimTrailingPunctuation(rawValue);
    if (value.length === 0) continue;
    const end = start + value.length;
    if (overlapsExisting(existing, start, end)) continue;
    if (accept !== undefined && !accept(value)) continue;
    existing.push({ index: start, end, value });
  }
}

function isDottedProseAbbreviation(value: string): boolean {
  if (value.includes("::")) return false;
  if (value.includes("/")) return false;
  const segments = value.split(".");
  return segments.length >= 2 && segments.every((segment) => segment.length === 1);
}

/**
 * Extract deduplicated code identifiers from text, preserving exact
 * punctuation and casing and returning them in first-appearance order.
 */
export function extractExactCodeIdentifiers(text: string): string[] {
  const source = String(text ?? "");
  if (source.length === 0) return [];

  const matches: IdentifierMatch[] = [];
  collectMatches(source, VERSIONED_PATH_PATTERN, matches);
  collectMatches(source, STANDALONE_VERSION_PATTERN, matches);
  collectMatches(source, FILE_PATH_PATTERN, matches);
  collectMatches(source, QUALIFIED_SYMBOL_PATTERN, matches, (value) =>
    !isDottedProseAbbreviation(value),
  );
  collectMatches(source, SNAKE_CASE_PATTERN, matches);
  collectMatches(source, CAMEL_CASE_PATTERN, matches);
  collectMatches(source, HYPHEN_CODE_PATTERN, matches, (value) => /\d/.test(value));

  matches.sort((a, b) => a.index - b.index || a.end - b.end);

  const seen = new Set<string>();
  const identifiers: string[] = [];
  for (const match of matches) {
    if (seen.has(match.value)) continue;
    seen.add(match.value);
    identifiers.push(match.value);
  }
  return identifiers;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsExactIdentifier(documentText: string, identifier: string): boolean {
  if (identifier.length === 0) return false;
  const pattern = new RegExp(
    `(?<![A-Za-z0-9_$])${escapeRegExp(identifier)}(?![A-Za-z0-9_$])`,
  );
  return pattern.test(documentText);
}

function isVersionedPath(identifier: string): boolean {
  return VERSIONED_PATH_TEST.test(identifier);
}

/**
 * Score how many query identifiers appear verbatim (case- and
 * punctuation-sensitive, boundary-aligned) in the document text.
 */
export function scoreExactCodeIdentifierPreservation(
  query: string,
  documentText: string,
): CodeIdentifierMatchResult {
  const queryIdentifiers = extractExactCodeIdentifiers(query);
  const document = String(documentText ?? "");
  const matchedIdentifiers = queryIdentifiers.filter((identifier) =>
    containsExactIdentifier(document, identifier),
  );
  const exactMatchRatio =
    queryIdentifiers.length === 0
      ? 1
      : matchedIdentifiers.length / queryIdentifiers.length;
  const versionedPathsMatched = matchedIdentifiers.filter(isVersionedPath);

  return {
    schema: P79_CODE_IDENTIFIER_SCHEMA,
    queryIdentifiers,
    matchedIdentifiers,
    exactMatchRatio,
    versionedPathsMatched,
  };
}

/**
 * Audit whether a transfer suite has fresh identity, independent custody and
 * no benchmark-specific routing or reuse of development suites.
 */
export function auditTransferSuiteCustody(input: {
  suiteId: string;
  devSuiteIds: readonly string[];
  benchmarkSpecificRoutingDetected: boolean;
  independentCustodyDigest: string | null;
}): TransferCustodyAudit {
  const suiteId = typeof input?.suiteId === "string" ? input.suiteId : "";
  const devSuiteIds = Array.isArray(input?.devSuiteIds) ? input.devSuiteIds : [];
  const devReuseDetected = devSuiteIds.includes(suiteId);
  const benchmarkRoutingDetected = input?.benchmarkSpecificRoutingDetected === true;
  const digest = input?.independentCustodyDigest;
  const hasIndependentCustodyDigest =
    typeof digest === "string" && digest.trim().length > 0;

  const reasons: string[] = [];
  if (devReuseDetected) reasons.push("dev_suite_reused");
  if (benchmarkRoutingDetected) reasons.push("benchmark_specific_routing");
  if (!hasIndependentCustodyDigest) reasons.push("missing_independent_custody_digest");

  const valid =
    !devReuseDetected && !benchmarkRoutingDetected && hasIndependentCustodyDigest;

  return {
    schema: P79_CODE_IDENTIFIER_SCHEMA,
    valid,
    devReuseDetected,
    benchmarkRoutingDetected,
    reasons,
  };
}
